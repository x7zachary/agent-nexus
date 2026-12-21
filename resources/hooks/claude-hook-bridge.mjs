import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {
    event: '',
    portFile: path.join(os.homedir(), '.agent-nexus-port.json'),
    fallbackPs1: '',
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--event' && argv[i + 1]) {
      out.event = argv[++i];
    } else if (arg === '--port-file' && argv[i + 1]) {
      out.portFile = argv[++i];
    } else if (arg === '--fallback-ps1' && argv[i + 1]) {
      out.fallbackPs1 = argv[++i];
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
    // Ignore malformed port file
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
    if (process.env.CLAUDE_CODE_ENTRYPOINT) {
      headers['X-Nexus-Entrypoint'] = String(process.env.CLAUDE_CODE_ENTRYPOINT);
    }
    if (endpoint.token) {
      headers['X-Nexus-Token'] = endpoint.token;
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: endpoint.port,
        path: `/api/events/claude?event=${encodeURIComponent(eventName)}`,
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

function clampPct(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function formatStatusLineStdout(rawInput) {
  try {
    const parsed = rawInput.trim() ? JSON.parse(rawInput) : {};
    const modelName =
      (parsed.model && (parsed.model.display_name || parsed.model.id)) || 'Claude';
    const parts = [String(modelName)];

    if (parsed.context_window && typeof parsed.context_window.used_percentage === 'number') {
      parts.push(`Ctx ${clampPct(parsed.context_window.used_percentage)}%`);
    }
    const rl = parsed.rate_limits;
    if (rl && typeof rl === 'object') {
      if (rl.five_hour && typeof rl.five_hour.used_percentage === 'number') {
        parts.push(`5h 剩${clampPct(100 - rl.five_hour.used_percentage)}%`);
      }
      if (rl.seven_day && typeof rl.seven_day.used_percentage === 'number') {
        parts.push(`周 剩${clampPct(100 - rl.seven_day.used_percentage)}%`);
      }
    }
    return `${parts.join(' · ')}\n`;
  } catch {
    return 'Claude\n';
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const rawInput = await readStdin(250);
  const endpoint = readTargetEndpoint(args.portFile);
  const delivered = await postLocalEvent(endpoint, args.event, Buffer.from(rawInput, 'utf-8'));

  if (args.event === 'StatusLine') {
    process.stdout.write(formatStatusLineStdout(rawInput));
    return;
  }

  const envEntrypoint = String(process.env.CLAUDE_CODE_ENTRYPOINT || '')
    .trim()
    .toLowerCase();
  const isHeadlessSdk =
    envEntrypoint.startsWith('sdk') ||
    envEntrypoint === 'non-interactive' ||
    envEntrypoint === 'headless' ||
    envEntrypoint === 'print';

  if (!delivered && !isHeadlessSdk && args.event === 'Notification' && args.fallbackPs1) {
    try {
      const parsed = rawInput.trim() ? JSON.parse(rawInput) : {};
      if (parsed.notification_type === 'permission_prompt' && fs.existsSync(args.fallbackPs1)) {
        spawnSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', args.fallbackPs1],
          {
            input: rawInput,
            encoding: 'utf-8',
            timeout: 14000,
            windowsHide: true,
          },
        );
      }
    } catch {
      // Never block Claude if fallback fails
    }
  }
}

main();
