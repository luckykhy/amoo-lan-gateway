'use strict';

const { execFileSync } = require('node:child_process');

const DEFAULT_ADB = 'D:\\Portable\\2-tools\\android-toolchain\\android-sdk\\platform-tools\\adb.exe';

function adbExec(args, options = {}) {
  const adb = options.adb || process.env.AMOO_ADB_PATH || DEFAULT_ADB;
  return execFileSync(adb, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs || 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function assertDevice(serial, options = {}) {
  const devices = adbExec(['devices'], options).split(/\r?\n/).slice(1).map((line) => line.trim().split(/\s+/)[0]);
  if (!devices.includes(serial)) throw new Error(`device_not_connected:${serial}`);
}

function createForward(options = {}) {
  const serial = options.serial || process.env.AMOO_ADB_SERIAL || '192.168.2.56:33865';
  const target = options.target || 'tcp:18789';
  assertDevice(serial, options);
  const output = adbExec(['-s', serial, 'forward', 'tcp:0', target], options);
  const port = Number(output);
  if (!Number.isInteger(port) || port <= 0) throw new Error('adb_forward_failed');
  return {
    serial,
    target,
    port,
    host: '127.0.0.1',
    remove() {
      try { adbExec(['-s', serial, 'forward', '--remove', `tcp:${port}`], options); }
      catch { /* best effort cleanup */ }
    },
  };
}

module.exports = { DEFAULT_ADB, adbExec, assertDevice, createForward };
