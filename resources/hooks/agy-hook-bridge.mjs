import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {
    event: '',
    portFile: path.join(os.homedir(), '.agent-nexus-port.json'),
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--event' && argv[i + 1]) {
      out.event = argv[++i];
    } else if (arg === '--port-file' && argv[i + 1]) {
      out.portFile = argv[++i];
    }
  }
  return out;
}

function readStdin(timeoutMs = 250) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        process.stdin.removeAllListeners();
        process.stdin.pause();
        resolve(Buffer.concat(chunks).toString('utf-8'));
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function readTargetEndpoint(portFile) {
  try {
    if (fs.existsSync(portFile)) {
      const data = JSON.parse(fs.readFileSync(portFile, 'utf-8'));
      if (typeof data.port === 'number' && data.port > 0) {
        return {
          port: data.port,
          token: typeof data.token === 'string' ? data.token : '',
        };
      }
    }
  } catch {
    // Ignore
  }
  return { port: 0, token: '' };
}

function postLocalEvent(endpoint, eventName, bodyBuffer) {
  return new Promise((resolve) => {
    if (!endpoint.port) {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': bodyBuffer.length,
      'X-Nexus-Parent-Pid': String(process.ppid || 0),
    };
    if (endpoint.token) {
      headers['X-Nexus-Token'] = endpoint.token;
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: endpoint.port,
        path: `/api/events/antigravity?event=${encodeURIComponent(eventName)}`,
        method: 'POST',
        headers,
        timeout: 150,
      },
      (res) => {
        res.resume();
        done(res.statusCode === 200);
      },
    );

    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.write(bodyBuffer);
    req.end();
  });
}

async function main() {
  const args = parseArgs(process.argv);
  const rawInput = await readStdin(250);
  const endpoint = readTargetEndpoint(args.portFile);
  await postLocalEvent(endpoint, args.event, Buffer.from(rawInput, 'utf-8'));

  // Emit strict protojson output required by Antigravity hooks contract
  if (args.event === 'Stop') {
    process.stdout.write('{"decision":"allow_stop"}\n');
  } else {
    process.stdout.write('{}\n');
  }
}

main();
