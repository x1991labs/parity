//! Which addresses a run may connect to.
//!
//! The rule is an allow-list by exclusion: IPv4 must be outside every special-purpose block;
//! IPv6 must be inside global unicast (`2000::/3`) and outside the special blocks carved from
//! it. Transition forms that embed an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64, 6to4,
//! Teredo) are refused as whole prefixes, whatever address they embed: no public API is
//! published on one, and refusing the prefix leaves no decoding to get wrong.
//!
//! On top of that an operator lists the executor's own addresses and its platform's ranges
//! ([`NetPolicy::with_denied`]).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// An address block in CIDR notation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl Cidr {
    /// Parses `10.0.0.0/8`, `fd00::/8`, or a bare address (a /32 or /128).
    pub fn parse(text: &str) -> Result<Cidr, String> {
        let text = text.trim();
        let (address, prefix) = match text.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (text, None),
        };
        let network: IpAddr = address.parse().map_err(|_| format!("`{text}` is not an address block"))?;
        let width = if network.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(p) => p
                .parse::<u8>()
                .ok()
                .filter(|p| *p <= width)
                .ok_or_else(|| format!("`{text}` has an invalid prefix length"))?,
            None => width,
        };
        Ok(Cidr { network, prefix })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u32::MAX << (32 - self.prefix) };
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u128::MAX << (128 - self.prefix) };
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

impl std::fmt::Display for Cidr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.network, self.prefix)
    }
}

const fn v4(a: u8, b: u8, c: u8, d: u8, prefix: u8) -> Cidr {
    Cidr {
        network: IpAddr::V4(Ipv4Addr::new(a, b, c, d)),
        prefix,
    }
}

const fn v6(segments: [u16; 8], prefix: u8) -> Cidr {
    let s = segments;
    Cidr {
        network: IpAddr::V6(Ipv6Addr::new(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7])),
        prefix,
    }
}

/// IPv4 blocks that are never a customer's public API (IANA special-purpose registry).
pub const DENIED_V4: &[(Cidr, &str)] = &[
    (v4(0, 0, 0, 0, 8), "the unspecified network (0.0.0.0/8)"),
    (v4(10, 0, 0, 0, 8), "a private network (10.0.0.0/8)"),
    (v4(100, 64, 0, 0, 10), "carrier-grade NAT space (100.64.0.0/10)"),
    (v4(127, 0, 0, 0, 8), "loopback (127.0.0.0/8)"),
    (
        v4(169, 254, 0, 0, 16),
        "link-local, which includes cloud metadata services (169.254.0.0/16)",
    ),
    (v4(172, 16, 0, 0, 12), "a private network (172.16.0.0/12)"),
    (v4(192, 0, 0, 0, 24), "reserved for protocol assignments (192.0.0.0/24)"),
    (v4(192, 0, 2, 0, 24), "a documentation range (192.0.2.0/24)"),
    (v4(192, 88, 99, 0, 24), "the 6to4 relay range (192.88.99.0/24)"),
    (v4(192, 168, 0, 0, 16), "a private network (192.168.0.0/16)"),
    (v4(198, 18, 0, 0, 15), "a benchmarking range (198.18.0.0/15)"),
    (v4(198, 51, 100, 0, 24), "a documentation range (198.51.100.0/24)"),
    (v4(203, 0, 113, 0, 24), "a documentation range (203.0.113.0/24)"),
    (v4(224, 0, 0, 0, 4), "multicast (224.0.0.0/4)"),
    (v4(240, 0, 0, 0, 4), "reserved, which includes broadcast (240.0.0.0/4)"),
];

/// IPv6 blocks that are refused, checked before the global-unicast rule so the reason is exact.
pub const DENIED_V6: &[(Cidr, &str)] = &[
    (v6([0, 0, 0, 0, 0, 0, 0, 0], 128), "the unspecified address (::)"),
    (v6([0, 0, 0, 0, 0, 0, 0, 1], 128), "loopback (::1)"),
    (v6([0, 0, 0, 0, 0, 0xffff, 0, 0], 96), "an IPv4-mapped address (::ffff:0:0/96)"),
    (v6([0, 0, 0, 0, 0, 0, 0, 0], 96), "an IPv4-compatible address (::/96)"),
    (v6([0x64, 0xff9b, 0, 0, 0, 0, 0, 0], 96), "a NAT64 address (64:ff9b::/96)"),
    (
        v6([0x64, 0xff9b, 1, 0, 0, 0, 0, 0], 48),
        "a local-use NAT64 address (64:ff9b:1::/48)",
    ),
    (v6([0x100, 0, 0, 0, 0, 0, 0, 0], 64), "the discard prefix (100::/64)"),
    (v6([0x2001, 0, 0, 0, 0, 0, 0, 0], 32), "a Teredo address (2001::/32)"),
    (
        v6([0x2001, 0, 0, 0, 0, 0, 0, 0], 23),
        "reserved for protocol assignments (2001::/23)",
    ),
    (v6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32), "a documentation range (2001:db8::/32)"),
    (v6([0x2002, 0, 0, 0, 0, 0, 0, 0], 16), "a 6to4 address (2002::/16)"),
    (v6([0x3fff, 0, 0, 0, 0, 0, 0, 0], 20), "a documentation range (3fff::/20)"),
    (
        v6([0xfc00, 0, 0, 0, 0, 0, 0, 0], 7),
        "unique-local (fc00::/7), which includes fd00:ec2::254",
    ),
    (v6([0xfe80, 0, 0, 0, 0, 0, 0, 0], 10), "link-local (fe80::/10)"),
    (v6([0xfec0, 0, 0, 0, 0, 0, 0, 0], 10), "site-local (fec0::/10)"),
    (v6([0xff00, 0, 0, 0, 0, 0, 0, 0], 8), "multicast (ff00::/8)"),
];

const GLOBAL_UNICAST_V6: Cidr = v6([0x2000, 0, 0, 0, 0, 0, 0, 0], 3);

/// Why an address was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denial {
    pub address: IpAddr,
    pub reason: String,
}

impl std::fmt::Display for Denial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} is {}", self.address, self.reason)
    }
}

/// The built-in rule, with no operator additions.
pub fn classify(ip: IpAddr) -> Result<(), &'static str> {
    match ip {
        IpAddr::V4(_) => match DENIED_V4.iter().find(|(block, _)| block.contains(ip)) {
            Some((_, reason)) => Err(reason),
            None => Ok(()),
        },
        IpAddr::V6(_) => {
            if let Some((_, reason)) = DENIED_V6.iter().find(|(block, _)| block.contains(ip)) {
                return Err(reason);
            }
            if !GLOBAL_UNICAST_V6.contains(ip) {
                return Err("outside global unicast IPv6 space (2000::/3)");
            }
            Ok(())
        }
    }
}

/// The built-in rule plus the operator's own blocks.
#[derive(Debug, Clone, Default)]
pub struct NetPolicy {
    denied: Vec<Cidr>,
    #[cfg(feature = "test-hooks")]
    test_public: Vec<IpAddr>,
}

impl NetPolicy {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds blocks that are refused whatever the built-in rule says: the executor's own
    /// addresses, its subnet, its platform's internal ranges.
    pub fn with_denied(mut self, blocks: impl IntoIterator<Item = Cidr>) -> Self {
        self.denied.extend(blocks);
        self
    }

    pub fn denied_blocks(&self) -> &[Cidr] {
        &self.denied
    }

    /// TEST BUILDS ONLY. Treats these exact addresses as public so the test-suite can stand a
    /// "public" server on loopback. Operator-denied blocks still win.
    #[cfg(feature = "test-hooks")]
    pub fn with_test_public(mut self, addresses: impl IntoIterator<Item = IpAddr>) -> Self {
        self.test_public.extend(addresses);
        self
    }

    #[cfg(feature = "test-hooks")]
    pub fn test_public(&self) -> &[IpAddr] {
        &self.test_public
    }

    pub fn check(&self, ip: IpAddr) -> Result<(), Denial> {
        if let Some(block) = self.denied.iter().find(|block| block.contains(ip)) {
            return Err(Denial {
                address: ip,
                reason: format!("in a range this executor is configured to refuse ({block})"),
            });
        }
        #[cfg(feature = "test-hooks")]
        if self.test_public.contains(&ip) {
            return Ok(());
        }
        classify(ip).map_err(|reason| Denial {
            address: ip,
            reason: reason.to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn denied(text: &str) -> bool {
        classify(text.parse().unwrap()).is_err()
    }

    #[test]
    fn refuses_every_forbidden_ipv4_range() {
        for address in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "169.254.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.0.0.1",
            "192.0.0.170",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.0.1",
            "192.168.255.254",
            "198.18.0.1",
            "198.19.255.254",
            "198.51.100.7",
            "203.0.113.9",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(denied(address), "{address} must be refused");
        }
    }

    #[test]
    fn allows_public_ipv4_next_to_each_forbidden_range() {
        for address in [
            "1.1.1.1",
            "8.8.8.8",
            "9.255.255.255",
            "11.0.0.0",
            "100.63.255.255",
            "100.128.0.0",
            "126.255.255.255",
            "128.0.0.1",
            "169.253.255.255",
            "169.255.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.0.1.1",
            "192.0.3.1",
            "192.167.255.255",
            "192.169.0.0",
            "198.17.255.255",
            "198.20.0.0",
            "198.51.99.255",
            "198.51.101.0",
            "203.0.112.255",
            "203.0.114.0",
            "223.255.255.255",
        ] {
            assert!(!denied(address), "{address} is public and must be allowed");
        }
    }

    #[test]
    fn refuses_every_forbidden_ipv6_range() {
        for address in [
            "::",
            "::1",
            "::ffff:10.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:8.8.8.8",
            "::10.0.0.1",
            "::7f00:1",
            "64:ff9b::a00:1",
            "64:ff9b::7f00:1",
            "64:ff9b::808:808",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:0:a00:1::1",
            "2001:2::1",
            "2001:10::1",
            "2001:db8::1",
            "2002:a00:1::1",
            "2002:7f00:1::1",
            "2002:c0a8:101::1",
            "3fff::1",
            "fc00::1",
            "fd00:ec2::254",
            "fdff:ffff::1",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "ff02::1",
            "ff0e::1",
            "4000::1",
            "8000::1",
            "e000::1",
            "1::1",
        ] {
            assert!(denied(address), "{address} must be refused");
        }
    }

    #[test]
    fn allows_global_unicast_ipv6() {
        for address in [
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
            "2a00:1450:4001::64",
            "2001:200::1",
            "2003::1",
            "3ffe::1",
        ] {
            assert!(!denied(address), "{address} is public and must be allowed");
        }
    }

    #[test]
    fn operator_blocks_are_refused_even_when_public() {
        let policy = NetPolicy::new().with_denied([Cidr::parse("34.120.0.7").unwrap(), Cidr::parse("2600:1900::/28").unwrap()]);
        assert!(policy.check("34.120.0.7".parse().unwrap()).is_err());
        assert!(policy.check("34.120.0.8".parse().unwrap()).is_ok());
        assert!(policy.check("2600:1900:4000::1".parse().unwrap()).is_err());
        assert!(policy.check("2600:1910::1".parse().unwrap()).is_ok());
    }

    #[test]
    fn operator_blocks_win_over_the_test_hook() {
        let policy = NetPolicy::new()
            .with_test_public(["127.0.0.1".parse().unwrap()])
            .with_denied([Cidr::parse("127.0.0.0/8").unwrap()]);
        assert!(policy.check("127.0.0.1".parse().unwrap()).is_err());
    }

    #[test]
    fn the_test_hook_exempts_only_the_exact_address() {
        let policy = NetPolicy::new().with_test_public(["127.0.0.1".parse().unwrap()]);
        assert!(policy.check("127.0.0.1".parse().unwrap()).is_ok());
        assert!(policy.check("127.0.0.2".parse().unwrap()).is_err());
        assert!(policy.check("::1".parse().unwrap()).is_err());
        assert!(policy.check("::ffff:127.0.0.1".parse().unwrap()).is_err());
    }

    #[test]
    fn cidr_parsing() {
        assert!(Cidr::parse("10.0.0.0/8").unwrap().contains("10.9.9.9".parse().unwrap()));
        assert!(!Cidr::parse("10.0.0.0/8").unwrap().contains("11.0.0.0".parse().unwrap()));
        assert!(Cidr::parse("0.0.0.0/0").unwrap().contains("8.8.8.8".parse().unwrap()));
        assert!(!Cidr::parse("0.0.0.0/0").unwrap().contains("::1".parse().unwrap()));
        assert!(Cidr::parse("10.0.0.0/33").is_err());
        assert!(Cidr::parse("fd00::/129").is_err());
        assert!(Cidr::parse("example.com/8").is_err());
    }
}
