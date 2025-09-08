const express = require("express");
const { SerialPort } = require("serialport");
const { ReadlineParser } = require("@serialport/parser-readline");
const http = require("http");
const socketIo = require("socket.io");
const mysql = require("mysql2/promise");
const cors = require("cors");

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());
app.use(express.static("public"));

// Database configuration
const dbConfig = {
  host: 'localhost',
  user: 'root',
  password: '', 
  database: 'gas_monitoring',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  acquireTimeout: 60000,
  timeout: 60000
};

// Create connection pool
const pool = mysql.createPool(dbConfig);

// Test database connection
async function testConnection() {
  try {
    const connection = await pool.getConnection();
    console.log('Database connected successfully');
    connection.release();
  } catch (error) {
    console.error('Database connection failed:', error.message);
    console.log('Please make sure MySQL is running and database "gas_monitoring" exists');
  }
}

// Arduino Serial Port setup
let portArduino;
let parser;

try {
  portArduino = new SerialPort({ path: "COM3", baudRate: 9600 });
  parser = portArduino.pipe(new ReadlineParser({ delimiter: "\n" }));
  console.log('Arduino connected on COM3');
} catch (error) {
  console.error('Arduino connection failed:', error.message);
  console.log('Please check if Arduino is connected to COM3');
}

// Current test session tracking
let currentSessionId = null;
let isTestRunning = false;
let testStartTime = null;

// API Routes

// Get all test sessions
app.get('/api/history', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT 
        id,
        motor_brand,
        user_name,
        test_date,
        test_start_time,
        test_end_time,
        duration_seconds,
        total_readings,
        average_co,
        maximum_co,
        minimum_co,
        conclusion
      FROM test_sessions 
      WHERE motor_brand != 'TBD' AND user_name != 'TBD'
      ORDER BY test_date DESC
    `);
    
    res.json({
      success: true,
      data: rows
    });
  } catch (error) {
    console.error('Error fetching history:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch history'
    });
  }
});

// Get specific test session with readings
app.get('/api/history/:id', async (req, res) => {
  try {
    const sessionId = req.params.id;
    
    // Get session info
    const [sessionRows] = await pool.execute(`
      SELECT * FROM test_sessions WHERE id = ?
    `, [sessionId]);
    
    if (sessionRows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Test session not found'
      });
    }
    
    // Get all readings for this session
    const [readingsRows] = await pool.execute(`
      SELECT 
        reading_timestamp,
        time_display,
        analog_value,
        co_ppm,
        status
      FROM sensor_readings 
      WHERE session_id = ? 
      ORDER BY reading_timestamp ASC
    `, [sessionId]);
    
    res.json({
      success: true,
      data: {
        session: sessionRows[0],
        readings: readingsRows
      }
    });
  } catch (error) {
    console.error('Error fetching test detail:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch test detail'
    });
  }
});

// Start new test session - PERBAIKAN UTAMA
app.post('/api/test/start', async (req, res) => {
  try {
    if (isTestRunning) {
      return res.status(400).json({
        success: false,
        error: 'Test is already running'
      });
    }
    
    testStartTime = new Date();
    
    // Buat session baru dengan placeholder yang akan diupdate nanti
    const [result] = await pool.execute(`
      INSERT INTO test_sessions (
        motor_brand, user_name, test_start_time, test_end_time,
        duration_seconds, total_readings, average_co, maximum_co, minimum_co
      ) VALUES (?, ?, ?, ?, 0, 0, 0.00, 0.00, 0.00)
    `, ['TEMP', 'TEMP', testStartTime, testStartTime]);
    
    currentSessionId = result.insertId;
    isTestRunning = true;
    
    res.json({
      success: true,
      sessionId: currentSessionId,
      message: 'Test session started successfully'
    });
    
    console.log('New test session started:', currentSessionId);
  } catch (error) {
    console.error('Error starting test:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to start test session'
    });
  }
});

// End test session and save results - PERBAIKAN UTAMA
app.post('/api/test/end', async (req, res) => {
  try {
    const { motorBrand, userName, testResults } = req.body;
    
    console.log('Received end test request:', {
      motorBrand,
      userName,
      testResults,
      currentSessionId,
      isTestRunning
    });
    
    if (!isTestRunning || !currentSessionId) {
      return res.status(400).json({
        success: false,
        error: 'No active test session'
      });
    }
    
    if (!motorBrand || !userName || !testResults) {
      return res.status(400).json({
        success: false,
        error: 'Missing required data: motorBrand, userName, or testResults'
      });
    }
    
    const testEndTime = new Date();
    
    // Update test session dengan data lengkap
    const [updateResult] = await pool.execute(`
      UPDATE test_sessions SET
        motor_brand = ?,
        user_name = ?,
        test_end_time = ?,
        duration_seconds = ?,
        total_readings = ?,
        average_co = ?,
        maximum_co = ?,
        minimum_co = ?,
        conclusion = ?
      WHERE id = ?
    `, [
      motorBrand,
      userName,
      testEndTime,
      testResults.durationSeconds,
      testResults.totalReadings,
      testResults.averageCO,
      testResults.maximumCO,
      testResults.minimumCO,
      testResults.conclusion,
      currentSessionId
    ]);
    
    console.log('Update result:', updateResult);
    
    // Reset session state
    isTestRunning = false;
    const sessionId = currentSessionId;
    currentSessionId = null;
    testStartTime = null;
    
    res.json({
      success: true,
      sessionId: sessionId,
      message: 'Test session saved successfully'
    });
    
    console.log('Test session completed and saved:', sessionId);
  } catch (error) {
    console.error('Error ending test:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to save test session: ' + error.message
    });
  }
});

// Save individual sensor reading - PERBAIKAN
app.post('/api/reading', async (req, res) => {
  try {
    const { analog, co_ppm, timestamp, time_display } = req.body;
    
    if (!isTestRunning || !currentSessionId) {
      return res.status(400).json({
        success: false,
        error: 'No active test session'
      });
    }
    
    // Determine status
    let status;
    if (co_ppm <= 200) {
      status = 'SANGAT AMAN';
    } else if (co_ppm <= 400) {
      status = 'AMAN';
    } else if (co_ppm <= 600) {
      status = 'WASPADA';
    } else {
      status = 'BERBAHAYA';
    }
    
    // Insert sensor reading
    await pool.execute(`
      INSERT INTO sensor_readings (
        session_id, reading_timestamp, time_display, analog_value, co_ppm, status
      ) VALUES (?, ?, ?, ?, ?, ?)
    `, [currentSessionId, new Date(timestamp), time_display, analog, co_ppm, status]);
    
    res.json({
      success: true,
      message: 'Reading saved'
    });
  } catch (error) {
    console.error('Error saving reading:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to save reading'
    });
  }
});

// Delete test session
app.delete('/api/history/:id', async (req, res) => {
  try {
    const sessionId = req.params.id;
    
    // Delete test session (cascade will delete readings)
    const [result] = await pool.execute(`
      DELETE FROM test_sessions WHERE id = ?
    `, [sessionId]);
    
    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        error: 'Test session not found'
      });
    }
    
    res.json({
      success: true,
      message: 'Test session deleted successfully'
    });
    
    console.log('Test session deleted:', sessionId);
  } catch (error) {
    console.error('Error deleting test:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete test session'
    });
  }
});

// Get export data for specific session
app.get('/api/export/:id', async (req, res) => {
  try {
    const sessionId = req.params.id;
    
    // Get session info
    const [sessionRows] = await pool.execute(`
      SELECT * FROM test_sessions WHERE id = ?
    `, [sessionId]);
    
    if (sessionRows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Test session not found'
      });
    }
    
    // Get all readings
    const [readingsRows] = await pool.execute(`
      SELECT 
        reading_timestamp,
        time_display,
        analog_value,
        co_ppm,
        status
      FROM sensor_readings 
      WHERE session_id = ? 
      ORDER BY reading_timestamp ASC
    `, [sessionId]);
    
    const session = sessionRows[0];
    
    const exportData = {
      summary: {
        motorBrand: session.motor_brand,
        userName: session.user_name,
        testDate: session.test_date,
        testStartTime: session.test_start_time,
        testEndTime: session.test_end_time,
        durationSeconds: session.duration_seconds,
        totalReadings: session.total_readings,
        averageCO: session.average_co,
        maximumCO: session.maximum_co,
        minimumCO: session.minimum_co,
        conclusion: session.conclusion
      },
      readings: readingsRows.map((reading, index) => ({
        no: index + 1,
        timestamp: reading.reading_timestamp,
        time: reading.time_display,
        analogValue: reading.analog_value,
        coPpm: reading.co_ppm,
        status: reading.status
      }))
    };
    
    res.json({
      success: true,
      data: exportData
    });
    
  } catch (error) {
    console.error('Error fetching export data:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch export data'
    });
  }
});

// Dashboard statistics
app.get('/api/stats', async (req, res) => {
  try {
    // Get total sessions (exclude TBD entries)
    const [totalSessions] = await pool.execute(`
      SELECT COUNT(*) as count FROM test_sessions 
      WHERE motor_brand != 'TBD' AND motor_brand != 'TEMP'
    `);
    
    // Get total readings
    const [totalReadings] = await pool.execute('SELECT COUNT(*) as count FROM sensor_readings');
    
    // Get average CO across all completed tests
    const [avgCO] = await pool.execute(`
      SELECT AVG(average_co) as avg FROM test_sessions 
      WHERE average_co > 0 AND motor_brand != 'TBD' AND motor_brand != 'TEMP'
    `);
    
    // Get latest test
    const [latestTest] = await pool.execute(`
      SELECT motor_brand, user_name, test_date, conclusion 
      FROM test_sessions 
      WHERE motor_brand != 'TBD' AND motor_brand != 'TEMP'
      ORDER BY test_date DESC 
      LIMIT 1
    `);
    
    // Get status distribution
    const [statusDist] = await pool.execute(`
      SELECT conclusion, COUNT(*) as count 
      FROM test_sessions 
      WHERE conclusion IS NOT NULL AND motor_brand != 'TBD' AND motor_brand != 'TEMP'
      GROUP BY conclusion
    `);
    
    res.json({
      success: true,
      stats: {
        totalSessions: totalSessions[0].count,
        totalReadings: totalReadings[0].count,
        averageCO: parseFloat((avgCO[0].avg || 0).toFixed(2)),
        latestTest: latestTest[0] || null,
        statusDistribution: statusDist
      }
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch statistics'
    });
  }
});

// Cleanup incomplete sessions - FITUR BARU
app.post('/api/cleanup', async (req, res) => {
  try {
    const [result] = await pool.execute(`
      DELETE FROM test_sessions 
      WHERE motor_brand IN ('TBD', 'TEMP') OR user_name IN ('TBD', 'TEMP')
    `);
    
    res.json({
      success: true,
      message: `Cleaned up ${result.affectedRows} incomplete sessions`
    });
  } catch (error) {
    console.error('Error cleaning up:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to cleanup sessions'
    });
  }
});

// Socket.IO connection handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
  
  // Send current test status
  socket.emit('testStatus', { 
    isRunning: isTestRunning, 
    sessionId: currentSessionId 
  });
  
  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
  
  // Handle test start from client - PERBAIKAN
  socket.on('startTest', async () => {
    try {
      if (isTestRunning) {
        socket.emit('error', 'Test is already running');
        return;
      }
      
      testStartTime = new Date();
      
      // Create new test session with TEMP placeholder
      const [result] = await pool.execute(`
        INSERT INTO test_sessions (
          motor_brand, user_name, test_start_time, test_end_time,
          duration_seconds, total_readings, average_co, maximum_co, minimum_co
        ) VALUES (?, ?, ?, ?, 0, 0, 0.00, 0.00, 0.00)
      `, ['TEMP', 'TEMP', testStartTime, testStartTime]);
      
      currentSessionId = result.insertId;
      isTestRunning = true;
      
      socket.emit('testStarted', { sessionId: currentSessionId });
      socket.broadcast.emit('testStatus', { isRunning: true, sessionId: currentSessionId });
      
      console.log('Test session started via socket:', currentSessionId);
    } catch (error) {
      console.error('Error starting test via socket:', error);
      socket.emit('error', 'Failed to start test session');
    }
  });
  
  // Handle test stop from client - PERBAIKAN
  socket.on('stopTest', () => {
    if (isTestRunning) {
      socket.emit('testStopped', { sessionId: currentSessionId });
      socket.broadcast.emit('testStatus', { isRunning: false, sessionId: currentSessionId });
      console.log('Test session stopped via socket (waiting for save):', currentSessionId);
      // Note: Tidak reset session di sini, biarkan untuk proses save
    }
  });
});

// Arduino data processing - PERBAIKAN
if (parser) {
  parser.on("data", async (data) => {
    try {
      const clean = data.trim();
      console.log("Arduino data received:", clean);
      
      // Parse data (assuming format: "analog|co_ppm")
      const [analog, co_ppm] = clean.split("|").map(Number);
      
      if (isNaN(analog) || isNaN(co_ppm)) {
        console.log('Invalid data format:', clean);
        return;
      }
      
      // Always emit to all clients for real-time monitoring
      io.emit("gasData", clean);
      
      // Save to database only if test is running
      if (isTestRunning && currentSessionId) {
        try {
          const now = new Date();
          const timeDisplay = now.toLocaleTimeString('id-ID');
          
          // Determine status
          let status;
          if (co_ppm <= 200) {
            status = 'SANGAT AMAN';
          } else if (co_ppm <= 400) {
            status = 'AMAN';
          } else if (co_ppm <= 600) {
            status = 'WASPADA';
          } else {
            status = 'BERBAHAYA';
          }
          
          // Insert sensor reading
          await pool.execute(`
            INSERT INTO sensor_readings (
              session_id, reading_timestamp, time_display, analog_value, co_ppm, status
            ) VALUES (?, ?, ?, ?, ?, ?)
          `, [currentSessionId, now, timeDisplay, analog, co_ppm, status]);
          
          console.log(`Reading saved: Session=${currentSessionId}, CO=${co_ppm}ppm, Status=${status}`);
        } catch (dbError) {
          console.error('Error saving reading to database:', dbError);
        }
      }
    } catch (error) {
      console.error('Error processing Arduino data:', error);
    }
  });
}

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down server...');
  
  // Close Arduino connection
  if (portArduino && portArduino.isOpen) {
    portArduino.close();
  }
  
  // Close database pool
  await pool.end();
  
  process.exit(0);
});

// Error handling
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

// Cleanup incomplete sessions on startup - FITUR BARU
async function cleanupOnStartup() {
  try {
    const [result] = await pool.execute(`
      DELETE FROM test_sessions 
      WHERE motor_brand IN ('TBD', 'TEMP') OR user_name IN ('TBD', 'TEMP')
    `);
    if (result.affectedRows > 0) {
      console.log(`Cleaned up ${result.affectedRows} incomplete sessions on startup`);
    }
  } catch (error) {
    console.error('Error during startup cleanup:', error);
  }
}

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`Server running on http://localhost:${PORT}`);
  await testConnection();
  await cleanupOnStartup();
  console.log('Gas Emission Monitoring System Ready!');
  console.log('Waiting for Arduino data...');
});