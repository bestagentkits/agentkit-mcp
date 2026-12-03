import { describe, expect, it } from 'vitest';
import { classifyIp, parseIPv4, parseIPv6, rateLimitNetwork } from '../../src/net/ip.js';

describe('parseIPv4', () => {
  it('parses strict dotted quads only', () => {
    expect(parseIPv4('127.0.0.1')).toBe(0x7f000001);
    expect(parseIPv4('255.255.255.255')).toBe(0xffffffff);
    for (const bad of ['256.0.0.1', '1.2.3', '01.2.3.4', '0x7f.0.0.1', '1.2.3.4.5', '', 'a.b.c.d']) {
      expect(parseIPv4(bad)).toBeNull();
    }
  });
});

describe('parseIPv6', () => {
  it('expands compressed forms, brackets and embedded IPv4', () => {
    expect(parseIPv6('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(parseIPv6('[::1]')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('2001:db8::8:1')).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 8, 1]);
    expect(parseIPv6('::ffff:10.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0a00, 1]);
    expect(parseIPv6('::1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0, 0x0102, 0x0304]);
    expect(parseIPv6('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('rejects malformed input', () => {
    for (const bad of [
      '1::2::3',
      ':1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '12345::',
      'fe80::1%eth0',
      '1.2.3.4',
      '::ffff:1.2.3',
    ]) {
      expect(parseIPv6(bad)).toBeNull();
    }
  });
});

describe('classifyIp', () => {
  it.each([
    ['8.8.8.8', 'public'],
    ['1.1.1.1', 'public'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['172.32.0.1', 'public'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'private'],
    ['100.127.255.255', 'private'],
    ['100.128.0.1', 'public'],
    ['169.254.169.254', 'forbidden'],
    ['169.254.0.1', 'forbidden'],
    ['0.0.0.0', 'forbidden'],
    ['0.1.2.3', 'forbidden'],
    ['224.0.0.1', 'forbidden'],
    ['239.255.255.250', 'forbidden'],
    ['240.0.0.1', 'forbidden'],
    ['255.255.255.255', 'forbidden'],
    ['192.0.2.1', 'forbidden'],
    ['198.18.0.1', 'forbidden'],
    ['198.51.100.1', 'forbidden'],
    ['203.0.113.1', 'forbidden'],
  ])('IPv4 %s is %s', (address, expected) => {
    expect(classifyIp(address)).toBe(expected);
  });

  it.each([
    ['2606:4700:4700::1111', 'public'],
    ['::1', 'loopback'],
    ['::', 'forbidden'],
    ['fc00::1', 'private'],
    ['fd12:3456::1', 'private'],
    ['fe80::1', 'forbidden'],
    ['febf::1', 'forbidden'],
    ['fec0::1', 'forbidden'],
    ['ff02::1', 'forbidden'],
    ['2001:db8::1', 'forbidden'],
    ['3fff::1', 'forbidden'],
    ['100::1', 'forbidden'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:a9fe:a9fe', 'forbidden'],
    ['::ffff:10.0.0.1', 'private'],
    ['::ffff:8.8.8.8', 'public'],
    ['::127.0.0.1', 'loopback'],
    ['::169.254.169.254', 'forbidden'],
    ['64:ff9b::a9fe:a9fe', 'forbidden'],
    ['64:ff9b::10.0.0.1', 'private'],
    ['64:ff9b::8.8.8.8', 'public'],
    ['64:ff9b:1::1', 'private'],
    ['2002:7f00:1::', 'loopback'],
    ['2002:a9fe:a9fe::1', 'forbidden'],
    ['2002:808:808::1', 'public'],
    // Teredo: client address is the last 32 bits XOR 0xffffffff. 127.0.0.1 -> 80ff:fffe.
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', 'loopback'],
    ['2001:0:4136:e378:8000:63bf:f7f7:f7f7', 'public'],
  ])('IPv6 %s is %s', (address, expected) => {
    expect(classifyIp(address)).toBe(expected);
  });

  it('returns null for hostnames', () => {
    expect(classifyIp('example.com')).toBeNull();
  });
});

describe('rateLimitNetwork', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(rateLimitNetwork(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(rateLimitNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(rateLimitNetwork('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(rateLimitNetwork('2001:DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(rateLimitNetwork('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(rateLimitNetwork('[2001:db8:0:0:1::]')).toBe('2001:db8:0:0::/64');
    expect(rateLimitNetwork('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(rateLimitNetwork('2001:db8:1:3::1')).not.toBe(rateLimitNetwork('2001:db8:1:2::1'));
  });

  it('keeps anything else as its own key and gives null for nothing', () => {
    expect(rateLimitNetwork('Unix-Socket')).toBe('unix-socket');
    expect(rateLimitNetwork('  ')).toBeNull();
  });
});
