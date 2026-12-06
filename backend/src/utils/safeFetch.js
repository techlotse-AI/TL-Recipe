import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { badRequest } from '../errors.js';

// Outbound fetch for user-supplied URLs (recipe import). The server must not be
// usable as a proxy into the network it runs on, so every connection — including
// each redirect hop — is checked against non-public address ranges. The check
// happens inside the socket's DNS lookup, so the address that was validated is
// the address that gets connected to (no DNS-rebinding window).

const blockedAddresses = new net.BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) {
  blockedAddresses.addSubnet(prefix, bits, 'ipv4');
}
for (const [prefix, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8]
]) {
  blockedAddresses.addSubnet(prefix, bits, 'ipv6');
}

function mappedIpv4(address) {
  const dotted = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1];
  const hex = address.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex) return null;
  const high = parseInt(hex[1], 16);
  const low = parseInt(hex[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function isBlockedAddress(address) {
  const value = String(address || '').replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(value);
  if (family === 4) return blockedAddresses.check(value, 'ipv4');
  if (family === 6) {
    const v4 = mappedIpv4(value);
    if (v4) return blockedAddresses.check(v4, 'ipv4');
    return blockedAddresses.check(value, 'ipv6');
  }
  // Not an IP literal at all: refuse rather than guess.
  return true;
}

function blockedHostError() {
  const error = badRequest('This URL points to a private or internal address and cannot be imported');
  error.code = 'EBLOCKEDHOST';
  return error;
}

function guardedLookup(hostname, options, callback) {
  const lookupOptions = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
    if (error) {
      callback(error);
      return;
    }
    if (!addresses.length || addresses.some((entry) => isBlockedAddress(entry.address))) {
      callback(blockedHostError());
      return;
    }
    if (lookupOptions.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}

function decodeStream(response) {
  const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  return response;
}

function requestOnce(url, { headers, signal, maxBytes, allowPrivate }) {
  return new Promise((resolve, reject) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(hostname) && isBlockedAddress(hostname)) {
      reject(blockedHostError());
      return;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(
      url,
      {
        method: 'GET',
        headers: { ...headers, 'Accept-Encoding': 'gzip, deflate, br' },
        signal,
        agent: false,
        ...(allowPrivate ? {} : { lookup: guardedLookup })
      },
      (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          resolve({ redirect: response.headers.location });
          return;
        }

        const body = decodeStream(response);
        const chunks = [];
        let received = 0;
        body.on('data', (chunk) => {
          received += chunk.length;
          if (received > maxBytes) {
            request.destroy();
            reject(badRequest('The page is too large to import'));
            return;
          }
          chunks.push(chunk);
        });
        body.on('error', reject);
        body.on('end', () => {
          resolve({
            status,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    request.on('error', reject);
    request.end();
  });
}

export async function fetchPublicText(
  rawUrl,
  { headers = {}, timeoutMs = 15000, maxBytes = 5 * 1024 * 1024, maxRedirects = 5, allowPrivate = false } = {}
) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw badRequest('Only http and https URLs can be imported');
    }
    if (url.username || url.password) {
      throw badRequest('URLs with embedded credentials cannot be imported');
    }

    let result;
    try {
      result = await requestOnce(url, { headers, signal, maxBytes, allowPrivate });
    } catch (error) {
      if (error?.status) throw error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw badRequest('The recipe URL took too long to respond');
      }
      throw badRequest('Could not reach the recipe URL');
    }

    if (!result.redirect) return result;
    url = new URL(result.redirect, url);
  }

  throw badRequest('The recipe URL redirected too many times');
}
