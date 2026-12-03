import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  canonicalizeIp,
  DnsPinTable,
  EgressPolicy,
  gatewayPolicyDigest,
  HOST_SERVICE_NAME,
} from "../src/egress-policy.ts";

const sandbox = "sandbox-a";
const hostname = "api.example.test";
const publicIp = "93.184.215.14";
const hostServiceIp = "192.0.2.10";

describe("egress policy", () => {
  const scenarios = [
    {
      row: "N-02 non-allowlisted public IP",
      ip: publicIp,
      reason: "not-allowlisted",
    },
    {
      row: "N-03 direct IP without a pin",
      ip: publicIp,
      hosts: true,
      reason: "unpinned-ip",
    },
    {
      row: "N-03 explicit IP and port",
      ip: publicIp,
      explicitIp: true,
      reason: "allowlisted-ip",
      upstream: publicIp,
    },
    {
      row: "N-04 public IPv6 pinned",
      ip: "2606:4700:0000::1111",
      pinIp: "2606:4700::1111",
      reason: "allowlisted-host",
      upstream: "2606:4700::1111",
    },
    {
      row: "N-04 public IPv6 unpinned",
      ip: "2606:4700::1111",
      hosts: true,
      reason: "unpinned-ip",
    },
    {
      row: "N-05 NAT64 public IP",
      ip: "64:ff9b::5db8:d70e",
      pinIp: publicIp,
      reason: "allowlisted-host",
      upstream: publicIp,
    },
    {
      row: "N-06 metadata even with explicit allow",
      ip: "169.254.169.254",
      explicitIp: true,
      reason: "reserved-range",
    },
    {
      row: "N-07 msb IPv4 gateway if it reaches the policy",
      ip: "172.16.0.5",
      explicitIp: true,
      reason: "reserved-range",
    },
    {
      row: "N-07 msb IPv6 gateway if it reaches the policy",
      ip: "fd42:6d73:62:1::1",
      explicitIp: true,
      reason: "reserved-range",
    },
    {
      row: "N-08 published host service",
      ip: hostServiceIp,
      reason: "host-service",
      upstream: "127.0.0.1",
    },
    {
      row: "N-14 unlisted DoH resolver",
      ip: "1.1.1.1",
      reason: "not-allowlisted",
    },
    {
      row: "N-14 explicitly allowed HTTPS",
      ip: "1.1.1.1",
      explicitIp: true,
      reason: "allowlisted-ip",
      upstream: "1.1.1.1",
    },
  ];

  for (const {
    row,
    ip,
    hosts,
    explicitIp,
    pinIp,
    reason,
    upstream,
  } of scenarios) {
    test(row, () => {
      const policy = new EgressPolicy({
        allow: hosts || pinIp ? [{ hostname, port: 443 }] : [],
        allowIps: explicitIp ? [{ ip, port: 443 }] : [],
        hostServices: [
          {
            ip: hostServiceIp,
            hostname: HOST_SERVICE_NAME,
            port: 443,
            loopbackPort: 8080,
          },
        ],
      });
      if (pinIp) policy.dnsPins.pin(sandbox, hostname, pinIp, 60);
      const decision = policy.decideConnect({ ip, port: 443, sandbox });
      assert.equal(decision.reasonCode, reason);
      if (upstream) {
        assert.partialDeepStrictEqual(decision, {
          decision: "allow",
          channel: reason === "host-service" ? "host-service" : "egress",
          upstream: {
            ip: upstream,
            port: reason === "host-service" ? 8080 : 443,
          },
        });
      } else {
        assert.partialDeepStrictEqual(decision, {
          decision: "deny",
          upstream: null,
        });
      }
    });
  }

  for (const ip of [
    "0.0.0.0",
    "0.1.2.3",
    "10.255.1.2",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.1.2",
    "169.254.169.254",
    "172.31.255.255",
    "192.0.0.0",
    "192.0.0.255",
    "192.168.1.2",
    "198.18.0.0",
    "198.19.255.255",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.0",
    "255.255.255.255",
    "::",
    "::1",
    "100::",
    "100::ffff:ffff:ffff:ffff",
    "2002:0808:0808::1",
    "2002:7f00:0001::1",
    "2001::ffff:f7f7:f7f7",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "fc00::1",
    "fd42:6d73:62:1::1",
    "fd00::1",
    "fe80::1",
    "febf::1",
    "ff02::1",
    "::ffff:172.16.0.5",
    "::ffff:10.0.0.1",
    "64:ff9b::ac10:5",
    "64:ff9b::a00:1",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::",
    "64:ff9b::1",
    "::ffff:1",
    "64:ff9b:1::a9fe:a9fe",
    "::ffff:198.19.1.2",
    "64:ff9b::192.0.0.9",
  ])
    test(`reserved ${ip} overrides both IP and hostname allowance`, () => {
      const policy = new EgressPolicy({
        allow: [{ hostname, port: 443 }],
        allowIps: [{ ip, port: 443 }],
      });
      policy.dnsPins.pin(sandbox, hostname, ip, 60);
      assert.deepEqual(policy.decideConnect({ ip, port: 443, sandbox }), {
        decision: "deny",
        reasonCode: "reserved-range",
        channel: "egress",
        upstream: null,
      });
      const publicPolicy = new EgressPolicy(
        { allow: [], publicHttps: true },
        policy.dnsPins,
      );
      assert.equal(
        publicPolicy.decideConnect({ ip, port: 443, sandbox }).reasonCode,
        "reserved-range",
      );
    });

  test("public HTTPS denies pinned documentation addresses", () => {
    const policy = new EgressPolicy({ allow: [], publicHttps: true });
    for (const ip of [
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "2001:db8::1",
      "::ffff:192.0.2.1",
      "64:ff9b::cb00:7101",
    ]) {
      policy.dnsPins.pin(sandbox, hostname, ip, 60);
      assert.equal(
        policy.decideConnect({ ip, port: 443, sandbox }).reasonCode,
        "reserved-range",
      );
    }
  });

  test("public HTTPS denies reserved IPv4 and non-public IPv6 destinations", () => {
    const policy = new EgressPolicy(
      { allow: [], publicHttps: true },
      undefined,
      () => ({}),
    );
    for (const ip of [
      "::ffff:93.184.215.14",
      "::ffff:0:93.184.215.14",
      "64:ff9b::93.184.215.14",
      "192.88.99.1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "3fff:fff::1",
      "5f00::1",
      "1fff::1",
      "4000::1",
    ]) {
      policy.dnsPins.pin(sandbox, "api.example.com", ip, 60);
      assert.equal(
        policy.decideConnect({ ip, port: 443, sandbox }).reasonCode,
        "reserved-range",
        ip,
      );
    }
    const ip = "2001:3::1";
    const allowIps = [{ ip, port: 443 }];
    const destination = { ...allowIps[0]!, sandbox };
    assert.equal(
      new EgressPolicy({ allow: [], allowIps }).decideConnect(destination)
        .reasonCode,
      "allowlisted-ip",
    );
    assert.equal(
      new EgressPolicy({
        allow: [],
        allowIps,
        publicHttps: true,
      }).decideConnect(destination).reasonCode,
      "reserved-range",
    );
  });

  test("public HTTPS denies when an interface entry is malformed", () => {
    const policy = new EgressPolicy(
      { allow: [], publicHttps: true },
      undefined,
      () => ({ en0: [{ netmask: "255.255.255.0" }] }) as never,
    );
    policy.dnsPins.pin(sandbox, "api.example.com", "93.184.215.14", 60);
    assert.equal(
      policy.decideConnect({ ip: "93.184.215.14", port: 443, sandbox })
        .decision,
      "deny",
    );
  });

  test("public HTTPS refreshes host IPv4 and IPv6 interface prefixes on connect", () => {
    const onLink = ["93.184.215.14", "93.184.215.62", "2606:4700:abcd:1fff::1"];
    const offLink = ["93.184.215.64", "2606:4700:abcd:2000::1"];
    let interfaces = {};
    let enumerationFails = false;
    const policy = new EgressPolicy(
      {
        allow: [],
        allowIps: [{ ip: onLink[2]!, port: 443 }],
        publicHttps: true,
      },
      undefined,
      () => {
        if (enumerationFails) throw new Error("Fixture enumeration failure");
        return interfaces;
      },
    );
    const decide = (ip: string) =>
      policy.decideConnect({ ip, port: 443, sandbox });
    for (const ip of [...onLink, ...offLink])
      policy.dnsPins.pin(sandbox, "api.example.com", ip, 60);
    assert.equal(decide(onLink[0]!).reasonCode, "public-https");
    interfaces = {
      en0: [
        { address: "93.184.215.14", netmask: "255.255.255.192" },
        {
          address: "2606:4700:abcd:1234::10",
          netmask: "ffff:ffff:ffff:f000::",
        },
      ],
    };
    for (const ip of onLink)
      assert.equal(decide(ip).reasonCode, "reserved-range", ip);
    for (const ip of offLink)
      assert.equal(decide(ip).reasonCode, "public-https", ip);
    enumerationFails = true;
    assert.equal(decide(offLink[0]!).reasonCode, "reserved-range");
  });

  test("public HTTPS accepts only A and AAAA queries for public DNS names", () => {
    const policy = new EgressPolicy({ allow: [], publicHttps: true });
    for (const qtype of [1, 28])
      assert.deepEqual(policy.decideDns({ qname: "API.EXAMPLE.COM.", qtype }), {
        decision: "allow",
        reasonCode: "public-https",
        hostname: "api.example.com",
      });
    for (const qtype of [5, 12, 16, 65, 255])
      assert.equal(
        policy.decideDns({ qname: hostname, qtype }).reasonCode,
        "dns-type-refused",
      );
    for (const qname of [
      "intranet",
      "localhost",
      "sub.localhost",
      "host.local",
      "example.internal",
      "example.agent-bootstrap.internal.",
      HOST_SERVICE_NAME,
      "1.0.0.127.in-addr.arpa",
      "0.ip6.arpa",
      "host.lan",
      "host.home",
      "host.corp",
      "host.test",
      "host.invalid",
      "host.onion",
      "host.alt",
      "HOST.EXAMPLE.",
      "bad_label.example",
      "bad..example",
      publicIp,
    ])
      assert.equal(
        policy.decideDns({ qname, qtype: 1 }).reasonCode,
        "dns-not-allowlisted",
        qname,
      );
  });

  test("public HTTPS requires a live sandbox pin and TCP port 443", () => {
    let now = 0;
    const pins = new DnsPinTable(() => now);
    const policy = new EgressPolicy(
      { allow: [], publicHttps: true },
      pins,
      () => ({}),
    );
    const hostname = "api.example.com";
    const destination = { ip: publicIp, port: 443, sandbox };
    assert.equal(policy.decideConnect(destination).reasonCode, "unpinned-ip");
    pins.pin(sandbox, hostname, publicIp, 1);
    assert.deepEqual(policy.decideConnect(destination), {
      decision: "allow",
      reasonCode: "public-https",
      hostname,
      channel: "egress",
      upstream: { ip: publicIp, port: 443 },
    });
    assert.equal(
      policy.decideConnect({ ...destination, sandbox: "sandbox-b" }).reasonCode,
      "unpinned-ip",
    );
    assert.equal(
      policy.decideConnect({ ...destination, port: 8443 }).reasonCode,
      "not-allowlisted",
    );
    assert.equal(
      policy.decideConnect({ ...destination, protocol: "udp" }).reasonCode,
      "udp-refused",
    );
    now = 1000;
    assert.equal(policy.decideConnect(destination).reasonCode, "unpinned-ip");
  });

  test("public HTTPS picks the most recent live pin, including refreshed names", () => {
    let now = 0;
    const pins = new DnsPinTable(() => now);
    const policy = new EgressPolicy(
      { allow: [], publicHttps: true },
      pins,
      () => ({}),
    );
    const destination = { ip: publicIp, port: 443, sandbox };
    const pin = (name: string, ttl: number) =>
      pins.pin(sandbox, name, publicIp, ttl);
    const hostname = () => {
      const decision = policy.decideConnect(destination);
      return decision.decision === "allow" ? decision.hostname : undefined;
    };
    pin("a.example.com", 60);
    pin("z.example.com", 60);
    pin("local.test", 60);
    assert.equal(hostname(), "z.example.com");
    pin("a.example.com", 1);
    assert.equal(hostname(), "a.example.com");
    now = 1000;
    assert.equal(hostname(), "z.example.com");
  });

  const examples: [string, string | undefined][] = [
    ["::ffff:93.184.215.14", publicIp],
    ["64:FF9B:0:0:0:0:5db8:D70E", publicIp],
    ["64:ff9b::0.1.0.0", "0.1.0.0"],
    ["0:0:0:0:0:ffff:0:1", "0.0.0.1"],
    ["64:ff9b::", "0.0.0.0"],
    ["64:ff9b::1", "0.0.0.1"],
    ["::ffff:1", "::ffff:1"],
    ["2001:0DB8:0000:0:0:0:0:1", "2001:db8::1"],
    ["93.184.215.14\n", undefined],
    ["[::1]", undefined],
    ["fe80::1%en0", undefined],
    ["0127.0.0.1", undefined],
    ["127.1", undefined],
    ["0x7f000001", undefined],
    ["1::2::3", undefined],
    ["::ffff:999.0.0.1", undefined],
    ["example.test", undefined],
  ];
  for (const [input, expected] of examples)
    test(`canonicalizes ${JSON.stringify(input)} without accepting ambiguous forms`, () => {
      assert.equal(canonicalizeIp(input), expected);
    });

  test("does not treat the adjacent IPv6 prefix as discard-only", () => {
    const ip = "100::1:1:1:1:1";
    const policy = new EgressPolicy({
      allow: [],
      allowIps: [{ ip, port: 443 }],
    });
    assert.equal(
      policy.decideConnect({ ip, port: 443, sandbox }).decision,
      "allow",
    );
  });

  test("requires the same sandbox, exact hostname, port, and live TTL", () => {
    let now = 100;
    const pins = new DnsPinTable(() => now);
    const policy = new EgressPolicy({ allow: [{ hostname, port: 443 }] }, pins);
    const destination = { ip: publicIp, port: 443, sandbox };
    pins.pin(sandbox, `unlisted.${hostname}`, publicIp, 60);
    assert.equal(
      policy.decideConnect(destination).reasonCode,
      "not-allowlisted",
    );
    pins.pin(sandbox, "API.EXAMPLE.TEST.", "::ffff:93.184.215.14", 2);
    now = 2099;
    assert.partialDeepStrictEqual(policy.decideConnect(destination), {
      decision: "allow",
      hostname,
    });
    assert.equal(
      policy.decideConnect({ ...destination, sandbox: "sandbox-b" }).reasonCode,
      "unpinned-ip",
    );
    assert.equal(
      policy.decideConnect({ ...destination, port: 444 }).reasonCode,
      "not-allowlisted",
    );
    now = 2100;
    assert.equal(policy.decideConnect(destination).decision, "deny");
    pins.pin(sandbox, hostname, publicIp, 0);
    assert.equal(policy.decideConnect(destination).decision, "deny");
    pins.pin(sandbox, hostname, publicIp, 2);
    pins.clear(sandbox);
    assert.equal(policy.decideConnect(destination).reasonCode, "unpinned-ip");
  });

  test("uses the provider channel only with an exact allowed provider pin", () => {
    const provider = "provider.example.test";
    const providerBinding = { hostname: provider, port: 443 };
    const policy = new EgressPolicy({
      allow: [
        { hostname, port: 443 },
        providerBinding,
        { hostname: provider, port: 8443 },
      ],
      providerBinding,
      publicHttps: true,
      allowIps: [{ ip: publicIp, port: 443 }],
    });
    const destination = { ip: publicIp, port: 443, sandbox };
    assert.partialDeepStrictEqual(policy.decideConnect(destination), {
      reasonCode: "allowlisted-ip",
      channel: "egress",
    });
    policy.dnsPins.pin(sandbox, hostname, publicIp, 60);
    assert.partialDeepStrictEqual(policy.decideConnect(destination), {
      hostname,
      channel: "egress",
    });
    policy.dnsPins.pin(sandbox, provider, publicIp, 60);
    assert.partialDeepStrictEqual(policy.decideConnect(destination), {
      hostname: provider,
      channel: "provider-egress",
    });
    assert.partialDeepStrictEqual(
      policy.decideConnect({ ...destination, port: 8443 }),
      {
        channel: "egress",
      },
    );

    const bindingOnly = new EgressPolicy(
      { allow: [], providerBinding },
      policy.dnsPins,
    );
    assert.equal(bindingOnly.decideConnect(destination).decision, "deny");
    assert.equal(
      bindingOnly.decideDns({ qname: provider, qtype: 1 }).decision,
      "deny",
    );
  });

  test("serves exact A and AAAA names, with local answers for host services", () => {
    const policy = new EgressPolicy({
      allow: [{ hostname, port: 443 }],
      hostServices: [
        {
          ip: hostServiceIp,
          hostname: HOST_SERVICE_NAME,
          port: 443,
          loopbackPort: 8080,
        },
        {
          ip: hostServiceIp,
          hostname: HOST_SERVICE_NAME,
          port: 8443,
          loopbackPort: 8081,
        },
        {
          ip: "2001:db8::10",
          hostname: HOST_SERVICE_NAME,
          port: 443,
          loopbackPort: 8080,
        },
        {
          ip: "198.51.100.10",
          hostname: `mock.${HOST_SERVICE_NAME}`,
          port: 80,
          loopbackPort: 8080,
        },
        { ip: "203.0.113.10", port: 443, loopbackPort: 8080 },
      ],
    });
    for (const qtype of [1, 28]) {
      assert.deepEqual(
        policy.decideDns({ qname: "API.EXAMPLE.TEST.", qtype }),
        {
          decision: "allow",
          reasonCode: "allowlisted-host",
          hostname,
        },
      );
      assert.deepEqual(policy.decideDns({ qname: HOST_SERVICE_NAME, qtype }), {
        decision: "allow",
        reasonCode: "host-service",
        hostname: HOST_SERVICE_NAME,
        addresses: qtype === 1 ? [hostServiceIp] : ["2001:db8::10"],
      });
    }
    assert.partialDeepStrictEqual(
      policy.decideDns({ qname: `mock.${HOST_SERVICE_NAME}`, qtype: 28 }),
      { addresses: [] },
    );
    for (const qname of [
      `random.${hostname}`,
      `missing.${HOST_SERVICE_NAME}`,
      "host.microsandbox.internal",
      hostname + "\n",
      "foo..test",
      "203.0.113.10",
    ]) {
      assert.deepEqual(policy.decideDns({ qname, qtype: 1 }), {
        decision: "deny",
        reasonCode: "dns-not-allowlisted",
        response: "NXDOMAIN",
      });
    }
    for (const qtype of [5, 12, 16, 65, 255]) {
      assert.deepEqual(policy.decideDns({ qname: HOST_SERVICE_NAME, qtype }), {
        decision: "deny",
        reasonCode: "dns-type-refused",
        response: "NXDOMAIN",
      });
    }
    assert.partialDeepStrictEqual(
      policy.decideConnect({ ip: "::ffff:192.0.2.10", port: 8443, sandbox }),
      {
        upstream: { ip: "127.0.0.1", port: 8081 },
      },
    );
    assert.partialDeepStrictEqual(
      policy.decideConnect({ ip: "64:ff9b::c000:20a", port: 443, sandbox }),
      {
        upstream: { ip: "127.0.0.1", port: 8080 },
      },
    );
    const service = { ip: hostServiceIp, port: 443, sandbox };
    assert.equal("hostname" in policy.decideConnect(service), false);
    policy.dnsPins.pin(sandbox, HOST_SERVICE_NAME, hostServiceIp, 60);
    assert.partialDeepStrictEqual(policy.decideConnect(service), {
      hostname: HOST_SERVICE_NAME,
      channel: "host-service",
    });
    assert.equal(
      "hostname" in policy.decideConnect({ ...service, sandbox: "sandbox-b" }),
      false,
    );
    assert.equal(
      policy.decideConnect({ ip: hostServiceIp, port: 8080, sandbox }).decision,
      "deny",
    );
    assert.partialDeepStrictEqual(
      policy.decideConnect({ ip: "203.0.113.10", port: 443, sandbox }),
      {
        channel: "host-service",
        upstream: { ip: "127.0.0.1", port: 8080 },
      },
    );
  });

  test("public HTTPS preserves configured host services and changes both fingerprints", () => {
    const config = {
      allow: [],
      hostServices: [
        {
          ip: hostServiceIp,
          hostname: HOST_SERVICE_NAME,
          port: 80,
          loopbackPort: 8080,
        },
      ],
    };
    const baseline = new EgressPolicy(config);
    const policy = new EgressPolicy({ ...config, publicHttps: true });
    assert.notEqual(policy.policyId, baseline.policyId);
    assert.notEqual(gatewayPolicyDigest(policy), gatewayPolicyDigest(baseline));
    assert.deepEqual(
      policy.decideConnect({ ip: hostServiceIp, port: 80, sandbox }),
      baseline.decideConnect({ ip: hostServiceIp, port: 80, sandbox }),
    );
    assert.deepEqual(
      policy.decideDns({ qname: HOST_SERVICE_NAME, qtype: 1 }),
      baseline.decideDns({ qname: HOST_SERVICE_NAME, qtype: 1 }),
    );
    assert.equal(
      baseline.decideDns({ qname: hostname, qtype: 1 }).reasonCode,
      "dns-not-allowlisted",
    );
  });

  test("rejects invalid destinations, UDP, and alternate DNS ports", () => {
    const policy = new EgressPolicy({
      allow: [],
      allowIps: [{ ip: publicIp, port: 443 }],
    });
    const destination = { ip: publicIp, port: 443, sandbox };
    for (const port of [-1, 0, 53, 853, 443.5, 65536, NaN])
      assert.equal(
        policy.decideConnect({ ...destination, port }).reasonCode,
        "invalid-destination",
      );
    assert.equal(
      policy.decideConnect({ ...destination, ip: "api.example.test" })
        .reasonCode,
      "invalid-destination",
    );
    assert.equal(
      policy.decideConnect({ ...destination, protocol: "udp" }).reasonCode,
      "udp-refused",
    );
    assert.throws(
      () => new EgressPolicy({ allow: [{ hostname, port: 853 }] }),
      TypeError,
    );
  });

  test("refuses unsafe and ambiguous host service configuration", () => {
    const valid = {
      ip: hostServiceIp,
      hostname: HOST_SERVICE_NAME,
      port: 443,
      loopbackPort: 8080,
    };
    for (const invalid of [
      { ...valid, ip: "127.0.0.1" },
      { ...valid, ip: "64:ff9b::a9fe:a9fe" },
      { ...valid, ip: publicIp },
      { ...valid, hostname },
      { ...valid, loopbackPort: 0 },
      { ...valid, loopbackPort: 53 },
      { ...valid, loopbackPort: 853 },
    ])
      assert.throws(
        () => new EgressPolicy({ allow: [], hostServices: [invalid] }),
        TypeError,
      );
    assert.throws(
      () =>
        new EgressPolicy({
          allow: [],
          hostServices: [
            valid,
            { ...valid, ip: "::ffff:192.0.2.10", loopbackPort: 8081 },
          ],
        }),
      TypeError,
    );
    for (const name of [
      HOST_SERVICE_NAME,
      "host.microsandbox.internal",
      "*.example.test",
    ])
      assert.throws(
        () => new EgressPolicy({ allow: [{ hostname: name, port: 443 }] }),
        TypeError,
      );
  });

  test("hashes normalized, ordered rules and freezes independent copies", () => {
    const rule = { hostname: "API.EXAMPLE.TEST.", port: 443 };
    const explicit = { ip: "::ffff:93.184.215.14", port: 8443 };
    const service = {
      ip: hostServiceIp,
      hostname: HOST_SERVICE_NAME,
      port: 443,
      loopbackPort: 8080,
    };
    const policy = new EgressPolicy({
      providerBinding: rule,
      hostServices: [service],
      allow: [rule, { hostname: "other.example.test", port: 443 }, rule],
      allowIps: [explicit],
    });
    const equivalent = new EgressPolicy({
      allowIps: [{ port: 8443, ip: publicIp }],
      allow: [
        { port: 443, hostname: "other.example.test" },
        { port: 443, hostname },
      ],
      hostServices: [
        {
          loopbackPort: 8080,
          port: 443,
          hostname: HOST_SERVICE_NAME,
          ip: hostServiceIp,
        },
      ],
      providerBinding: { port: 443, hostname },
    });
    assert.match(policy.policyId, /^[a-f0-9]{64}$/);
    assert.equal(policy.policyId, equivalent.policyId);
    assert.notEqual(
      policy.policyId,
      new EgressPolicy({
        allow: policy.allow,
        allowIps: policy.allowIps,
        providerBinding: rule,
        hostServices: [{ ...service, loopbackPort: 8081 }],
      }).policyId,
    );
    rule.port = 80;
    explicit.port = 80;
    service.loopbackPort = 80;
    assert.equal(policy.providerBinding?.port, 443);
    assert.equal(policy.allow[0]?.port, 443);
    assert.equal(policy.allowIps[0]?.port, 8443);
    assert.equal(policy.hostServices[0]?.loopbackPort, 8080);
    for (const value of [
      policy,
      policy.providerBinding,
      policy.allow,
      policy.allowIps,
      policy.hostServices,
      ...policy.allow,
      ...policy.allowIps,
      ...policy.hostServices,
    ])
      assert.equal(Object.isFrozen(value), true);
  });
});
