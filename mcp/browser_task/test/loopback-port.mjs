// Loopback test fixture helper: Node fetch/undici rejects the WHATWG "bad port" list
// even for 127.0.0.1. Windows' dynamic port range can include those ports, so an
// ephemeral listen(0) may pick one and make fetch fixtures fail with "bad port".
// Bind with listen(0) and retry with a fresh ephemeral port whenever it lands on one.

// Exact list from Node's bundled undici (requestBadPort / badPortsSet).
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]);

export function isFetchBlockedPort(port) {
  return FETCH_BLOCKED_PORTS.has(Number(port));
}

export async function listenLoopback(server, host = '127.0.0.1', attempts = 8) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, host);
    });
    const { port } = server.address();
    if (!isFetchBlockedPort(port)) return port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error(`Failed to bind a fetch-safe loopback port after ${attempts} attempts.`);
}
