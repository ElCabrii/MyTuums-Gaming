/**
 * What a rate limit counts as one visitor: an IPv4 address, or the /64 of an IPv6 one, because a
 * single host owns a whole /64 and can take a new address in it for each request.
 */
export function clientRateLimitBucket(ip: string | undefined): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  // The URL parser checks an IPv6 address, and writes every spelling of it in one way.
  if (!URL.canParse(`http://[${ip}]`)) return "unknown";
  const address = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  // An IPv4 address written as IPv6. By its /64, all of them would be one visitor.
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (mapped) {
    const bytes = mapped.slice(1).flatMap((hex) => {
      const group = Number.parseInt(hex, 16);
      return [group >> 8, group & 255];
    });
    return bytes.join(".");
  }
  const [left = [], right = []] = address
    .split("::")
    .map((part) => (part === "" ? [] : part.split(":")));
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => "0");
  return `${[...left, ...zeros, ...right].slice(0, 4).join(":")}::/64`;
}
