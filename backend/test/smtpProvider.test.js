"use strict";

// Regression coverage for the SMTP provider after the nodemailer 7 -> 10
// security upgrade. Uses a local plain-SMTP test server only; no external
// network or real credentials are used.
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "smtp-provider-test-secret-0123456789abcdef0123456789";
process.env.ENV_FILE = path.join(require("node:os").tmpdir(), "smtp-provider-absent.env");

const EO = require("../emailOutbox");

function startSmtpServer() {
  const received = { commands: [], data: "" };
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 localhost ESMTP FarmerStoreTest\r\n");
    let buffer = "";
    let inData = false;
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          received.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        received.commands.push(line);
        const command = line.slice(0, 4).toUpperCase();
        if (command === "EHLO" || command === "HELO") socket.write("250 localhost\r\n");
        else if (command === "MAIL" || command === "RCPT") socket.write("250 2.1.0 ok\r\n");
        else if (command === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (command === "QUIT") {
          socket.write("221 2.0.0 bye\r\n");
          socket.end();
        } else socket.write("250 ok\r\n");
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, received }));
  });
}

test("nodemailer is on the patched major line", () => {
  const version = JSON.parse(fs.readFileSync(require.resolve("nodemailer/package.json"), "utf8")).version;
  const [major, minor, patch] = version.split(".").map(Number);
  assert.equal(major >= 10, true, `expected nodemailer >= 10.1.4, found ${version}`);
  if (major === 10) {
    assert.equal(minor > 1 || (minor === 1 && patch >= 4), true, `expected nodemailer >= 10.1.4, found ${version}`);
  }
});

test("SmtpMailProvider sends mail through nodemailer 10 with the existing options", async () => {
  const { server, port, received } = await startSmtpServer();
  try {
    const provider = new EO.SmtpMailProvider({
      host: "127.0.0.1",
      port,
      secure: false,
      user: "",
      password: "",
      from: "Farmer Store <no-reply@example.test>",
      timeoutMs: 3000,
    });
    assert.equal(provider.name, "smtp");
    const result = await provider.send({
      to: "customer@example.test",
      subject: "Verify your Farmer Store account",
      text: "Your verification code is 123456.",
      html: "<p>Your verification code is <b>123456</b>.</p>",
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, "smtp");
    assert.equal(typeof result.id, "string");
    assert.ok(result.id.length > 0);
    assert.ok(received.commands.some((line) => /^MAIL FROM:/i.test(line)));
    assert.ok(received.commands.some((line) => /^RCPT TO:<customer@example\.test>/i.test(line)));
    assert.match(received.data, /Subject: Verify your Farmer Store account/i);
    assert.match(received.data, /123456/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
