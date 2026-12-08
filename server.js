'use strict';

const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./src/app');

const PORT = Number(process.env.PORT || 3000);
const { server } = createApp({
  dbPath: path.join(__dirname, 'data', 'exam.sqlite'),
  uploadDir: path.join(__dirname, 'uploads'),
  publicDir: path.join(__dirname, 'public'),
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NextGen AI Institute Exam Portal running at:`);
  console.log(`  Local:   http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        console.log(`  Network: http://${iface.address}:${PORT}`);
      }
    }
  }
});
