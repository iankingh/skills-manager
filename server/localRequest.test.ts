import { describe, expect, it } from 'vitest';
import { isTrustedLocalRequest } from './localRequest.js';

describe('local HTTP request boundary', () => {
  it('accepts the local app and local CLI on the active server port', () => {
    expect(isTrustedLocalRequest({ host: '127.0.0.1:3847' }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(true);
    expect(isTrustedLocalRequest({ host: 'localhost:3847', origin: 'http://localhost:3847' }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(true);
    expect(isTrustedLocalRequest({ host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(true);
  });

  it.each(['[::1]:3847', '127.0.0.1:3847', 'localhost:3847'])('accepts IPv4/IPv6 loopback Host %s on allowed port', (host) => {
    expect(isTrustedLocalRequest({ host }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(true);
  });

  it('accepts portless IPv6 loopback only when port 80 is allowed', () => {
    expect(isTrustedLocalRequest({ host: '[::1]' }, { allowedPorts: [80], allowDevOrigin: false })).toBe(true);
    expect(isTrustedLocalRequest({ host: '::1' }, { allowedPorts: [80], allowDevOrigin: false })).toBe(true);
    expect(isTrustedLocalRequest({ host: '[::1]' }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(false);
    expect(isTrustedLocalRequest({ host: '::1' }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(false);
  });

  it('accepts a bracketed IPv6 loopback dev Origin only when allowDevOrigin is enabled', () => {
    expect(isTrustedLocalRequest({ host: '[::1]:3847', origin: 'http://[::1]:5173' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(true);
    expect(isTrustedLocalRequest({ host: '[::1]:3847', origin: 'http://[::1]:5173' }, { allowedPorts: [3847], allowDevOrigin: false })).toBe(false);
  });

  it('rejects cross-port localhost origins and hosts', () => {
    expect(isTrustedLocalRequest({ host: '127.0.0.1:3847', origin: 'http://127.0.0.1:9999' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: '127.0.0.1:3847', origin: 'http://localhost:8080' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: '127.0.0.1:9999' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: '[::1]:3847', origin: 'http://[::1]:8080' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
  });

  it.each([undefined, '', '::1:3847', '[::2]:3847', '[::1].evil.example:3847'])('rejects missing or invalid Host %s', (host) => {
    expect(isTrustedLocalRequest({ host }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
  });

  it.each(['null', 'not-a-url', 'file:///tmp/app', 'https://localhost:3847', 'http://[::2]:5173'])('rejects invalid Origin %s', (origin) => {
    expect(isTrustedLocalRequest({ host: '[::1]:3847', origin }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
  });

  it('keeps cross-site requests blocked for IPv6 loopback', () => {
    expect(isTrustedLocalRequest({ host: '[::1]:3847', 'sec-fetch-site': 'cross-site' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
  });

  it('rejects remote origins and rebinding hosts', () => {
    expect(isTrustedLocalRequest({ host: 'evil.example:3847' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: '127.0.0.1:3847', origin: 'https://evil.example' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: '127.0.0.1:3847', 'sec-fetch-site': 'cross-site' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
    expect(isTrustedLocalRequest({ host: 'localhost.evil.example:3847' }, { allowedPorts: [3847], allowDevOrigin: true })).toBe(false);
  });
});
