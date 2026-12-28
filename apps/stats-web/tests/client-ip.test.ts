import { expect, it } from "vitest";
import { clientRateLimitBucket } from "../src/client-ip.js";

it.each([
  {
    what: "every address and spelling of one /64",
    ips: [
      "2001:db8:abcd:12::1",
      "2001:db8:abcd:12:ffff:ffff:ffff:ffff",
      "2001:0DB8:ABCD:0012:0000:0000:0000:0001",
      "2001:db8:abcd:12::192.0.2.1",
    ],
    bucket: "2001:db8:abcd:12::/64",
  },
  { what: "the next /64", ips: ["2001:db8:abcd:13::1"], bucket: "2001:db8:abcd:13::/64" },
  {
    what: "a /64 whose own zeros are left out",
    ips: ["2001:db8::1", "2001:db8:0:0:1::", "2001:db8:0:0:1:2:3:4"],
    bucket: "2001:db8:0:0::/64",
  },
  { what: "a /64 that ends in a zero", ips: ["2001:db8:1::1"], bucket: "2001:db8:1:0::/64" },
  { what: "the loopback address", ips: ["::1"], bucket: "0:0:0:0::/64" },
  {
    what: "an IPv4 address, also when it is written as IPv6",
    ips: ["192.0.2.1", "::ffff:192.0.2.1", "::FFFF:c000:201", "0:0:0:0:0:ffff:192.0.2.1"],
    bucket: "192.0.2.1",
  },
  { what: "another IPv4 address", ips: ["::ffff:192.0.2.2", "192.0.2.2"], bucket: "192.0.2.2" },
  { what: "no address", ips: [undefined, "", "2001:db8:::1", "fe80::1%eth0"], bucket: "unknown" },
])("counts $what as one visitor", ({ ips, bucket }) => {
  expect(ips.map(clientRateLimitBucket)).toEqual(ips.map(() => bucket));
});
