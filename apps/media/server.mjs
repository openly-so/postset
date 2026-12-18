import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const maxInput = 26214400;
const options = { timeout: 18000, maxBuffer: 128000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };
let busy = false;

function output(response, status, headers = {}) {
  response.writeHead(status, { 'cache-control': 'no-store', 'connection': 'close', ...headers }).end();
}

export const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') return output(response, 204);
  const bluesky = request.url === '/jpeg-bluesky-v1';
  if (request.method !== 'POST') return output(response, 404);
  if (!bluesky && request.url !== '/jpeg-x-v1') return output(response, 404, { 'x-postset-media-error': 'route-not-found' });
  const maxOutput = bluesky ? 2_000_000 : 5_000_000;
  if (busy) return output(response, 503);
  const size = Number(request.headers['content-length'] || 0);
  if ((size && (!Number.isSafeInteger(size) || size < 1)) || size > maxInput) return output(response, 413);
  busy = true;
  let directory;
  try {
    let count = 0;
    const chunks = [];
    for await (const chunk of request) {
      count += chunk.byteLength;
      if (count > maxInput) return output(response, 413);
      chunks.push(chunk);
    }
    if (count < 4 || (size && count !== size)) return output(response, 400);
    directory = await mkdtemp(join(tmpdir(), 'postset-'));
    const source = join(directory, 'source');
    const destination = join(directory, 'variant.jpg');
    await writeFile(source, Buffer.concat(chunks), { mode: 0o600 });
    const selection = ['-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
      '-format_whitelist', 'png_pipe,jpeg_pipe,webp_pipe', '-max_alloc', '67108864', '-probesize', '1048576'];
    const probe = await execute('/usr/bin/ffprobe', [
      ...selection, '-show_entries', 'stream=codec_name,width,height', '-v', 'error', '-of', 'json', source,
    ], options);
    const [image] = JSON.parse(probe.stdout).streams ?? [];
    if (!image || !['png', 'mjpeg', 'webp'].includes(image.codec_name) || image.width * image.height > 36_000_000
      || image.width < 1 || image.height < 1) return output(response, 422);
    await execute('/usr/bin/ffmpeg', [
      '-nostdin', ...selection, '-threads', '1', '-i', source, '-filter_threads', '1',
      '-map', '0:v:0', '-map_metadata', '-1', '-an', '-sn', '-dn', '-frames:v', '1',
      '-vf', "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-q:v', bluesky ? '8' : '6', '-threads', '1', '-y', destination,
    ], options);
    const info = await stat(destination);
    if (!info.size || info.size > maxOutput) return output(response, 422);
    const body = await readFile(destination);
    response.writeHead(200, {
      'content-type': 'image/jpeg', 'content-length': body.byteLength, 'cache-control': 'no-store', 'connection': 'close',
    }).end(body);
  } catch (error) {
    output(response, error?.killed ? 503 : 422);
  } finally {
    if (directory) await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    busy = false;
  }
});
server.requestTimeout = 25000;
server.headersTimeout = 10000;
if (import.meta.main) server.listen(8080, '0.0.0.0');
