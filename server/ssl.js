import tls from 'node:tls';

/** With an ip, the site is asked there instead of where public DNS points. */
export function readCertificate(host, { ip = host, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    // Invalid certificates are exactly what we want to report, so don't reject them here.
    const socket = tls.connect({ host: ip, port: 443, servername: host, rejectUnauthorized: false });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`No answer within ${timeoutMs / 1000} seconds`)));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate();
      const trusted = socket.authorized;
      const reason = socket.authorizationError;
      socket.end();
      resolve({ certificate, trusted, reason });
    });
  });
}

/** Looks at the certificate the live site is actually serving. */
export async function checkSsl(host) {
  try {
    const { certificate, trusted, reason } = await readCertificate(host);
    if (!certificate?.valid_to) return { host, ok: false, message: 'No certificate returned' };
    const expiresAt = new Date(certificate.valid_to);
    let message = 'Valid';
    if (expiresAt < new Date()) message = 'Expired';
    else if (tls.checkServerIdentity(host, certificate)) message = 'Certificate is for a different website';
    else if (!trusted) message = `Not trusted (${reason?.code || reason || 'unknown reason'})`;
    return { host, ok: message === 'Valid', message, expiresAt: expiresAt.toISOString() };
  } catch (error) {
    return { host, ok: false, message: `Could not connect (${error.code || error.message})` };
  }
}
