jest.mock("../../utils/prisma", () => ({}));

const os = require("os");
const { MobileDevice } = require("../../models/mobileDevice");

describe("MobileDevice.connectionURL", () => {
  const originalEnvironment = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnvironment;
    jest.restoreAllMocks();
  });

  it("uses the first external IPv4 address outside production", () => {
    process.env.NODE_ENV = "development";
    jest.spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
      eth0: [
        { family: "IPv6", internal: false, address: "fe80::1" },
        { family: "IPv4", internal: false, address: "192.168.1.20" },
      ],
    });
    expect(MobileDevice.connectionURL()).toMatch(
      /^http:\/\/192\.168\.1\.20:\d+\/api\/mobile\?t=\w+$/
    );
  });

  it("falls back to loopback without an external IPv4 address", () => {
    process.env.NODE_ENV = "development";
    jest.spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    });
    expect(MobileDevice.connectionURL()).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/api\/mobile\?t=\w+$/
    );
  });

  it("keeps the relative path in production", () => {
    process.env.NODE_ENV = "production";
    expect(MobileDevice.connectionURL()).toMatch(/^\/api\/mobile\?t=\w+$/);
  });
});
