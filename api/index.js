'use strict';

const path = require('node:path');
const { createApp } = require('../src/app');

const app = createApp({
  publicDir: path.join(__dirname, '..', 'public'),
});

module.exports = (req, res) => app.requestHandler(req, res);
