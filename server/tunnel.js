import { createHash, timingSafeEqual } from 'node:crypto';
import ssh2 from 'ssh2';

const digest = (value) => createHash('sha256').update(value).digest();
const MAX_OUTPUT = 200_000;

/** hostKey is the server's known fingerprint ("SHA256:..."), so a fake server is refused. */
function connect({ host, port = 22, username, privateKey, hostKey }) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let trusted = true;
    const fail = (error) => {
      client.end();
      reject(trusted ? error : new Error('The SSH server has a different identity than expected'));
    };
    // Stays attached after connecting: a later failure closes the stream, which its user reports.
    client.on('error', fail);
    client.on('close', () => fail(new Error('The SSH connection was closed')));
    client.on('ready', () => resolve(client));
    client.connect({
      host,
      port,
      username,
      privateKey,
      algorithms: { serverHostKey: ['ssh-ed25519'] },
      hostVerifier: (key) => {
        const actual = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
        trusted = timingSafeEqual(digest(actual), digest(hostKey));
        return trusted;
      },
      readyTimeout: 10_000,
      keepaliveInterval: 5_000,
      keepaliveCountMax: 2,
    });
  });
}

/** Opens one connection to a port on the far side of an SSH server. */
export async function openTunnel(settings, target) {
  const client = await connect(settings);
  return new Promise((resolve, reject) => {
    client.on('close', () => reject(new Error('The SSH connection was closed')));
    client.forwardOut('127.0.0.1', 0, target.host, target.port, (error, stream) => {
      if (!error) return resolve({ stream, close: () => client.end() });
      client.end();
      return reject(error);
    });
  });
}

/** Runs one command with the given input and returns everything it printed. onOutput gets its normal output as it comes in, and returns true when it has seen enough. */
export async function runOnServer(settings, command, input, timeoutMs = 5 * 60 * 1000, onOutput = null) {
  const client = await connect(settings);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The server took too long')), timeoutMs);
      client.on('close', () => reject(new Error('The SSH connection was closed')));
      client.exec(command, (error, stream) => {
        if (error) return reject(error);
        let output = '';
        const collect = (chunk) => { output = (output + chunk).slice(-MAX_OUTPUT); };
        stream.on('data', collect);
        if (onOutput) stream.on('data', (chunk) => { if (onOutput(chunk)) resolve(output); });
        stream.stderr.on('data', collect);
        stream.on('close', () => resolve(output));
        return stream.end(input);
      });
    });
  } finally {
    clearTimeout(timer);
    client.end();
  }
}
