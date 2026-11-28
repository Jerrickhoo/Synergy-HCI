import { bearerToken, equalSecret } from "./secrets.js";
import { describeDevice } from "./auth-email.js";
import { mentorEmailKinds } from "../src/data/mentor-email.js";
import { createOperations, logFailure } from "./operations.js";
import { resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { openSupabase, createUploadStore } from "./supabase.js";
import {
  createWorkspace,
  WorkspaceError,
  profilePhotoFields,
} from "./workspace.js";
import { encode } from "../src/state/serialization.js";
import { configuration } from "./config.js";
import { readBody, inspectFile, inspectAvatar } from "./files.js";
import {
  attemptEmail,
  clientAddress,
  createAttemptLimiter,
} from "./rate-limit.js";

// Connects to Supabase first when it is configured, then opens the API.
export async function startApi(config = configuration()) {
  const supabase = config.supabase
    ? await openSupabase(config.supabase, config.file)
    : null;
  return createApi({ config, supabase });
}

export function createApi({
  config = configuration(),
  file = config.file,
  // From openSupabase(); required when config.supabase is set.
  supabase = null,
  authAttemptsPerMinute = 30,
  authAttemptsPerEmailPerMinute = 10,
} = {}) {
  if (config.supabase && !supabase)
    throw new Error(
      "Supabase is configured: start the API with startApi(), which connects to it first.",
    );
  const workspace = createWorkspace(
    file,
    supabase ? { ...config, replica: supabase.replica } : config,
  );
  const operations = createOperations(config, () => workspace.health());
  const uploads = createUploadStore(
    resolve(dirname(file), "uploads"),
    supabase?.client,
  );
  // Reads an upload, telling a file that exists nowhere (404) apart from
  // Supabase being unreachable for now (503).
  const readUpload = async (id, missing) => {
    try {
      return await uploads.read(id);
    } catch (error) {
      if (error.code === "ENOENT") throw new WorkspaceError(missing, 404);
      logFailure("upload_read_failed", error);
      throw new WorkspaceError(
        "Couldn't load this file right now. Try again in a moment.",
        503,
      );
    }
  };
  const storeUpload = async (metadata, bytes) => {
    try {
      await uploads.put(metadata, bytes);
    } catch (error) {
      logFailure("upload_store_failed", error);
      throw new WorkspaceError(
        "Couldn't save the file right now. Try again in a moment.",
        503,
      );
    }
  };
  const allowAttempt = createAttemptLimiter();
  const api = async function api(req, res, next) {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/")) return next?.();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (status, body) => {
      res.statusCode = status;
      res.end(encode(body));
    };
    try {
      // Pick up changes from any other server sharing this database first.
      workspace.refresh();
      const token = req.headers.authorization?.replace(/^Bearer /, "");
      if (req.method === "POST" && url.pathname === "/api/payments/webhook") {
        const body = (await readBody(req, 65536)).toString("utf8");
        return send(
          200,
          workspace.paymentWebhook(body, req.headers["x-payment-signature"]),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        const health = operations.health();
        if (!supabase) return send(health.ok ? 200 : 503, health);
        // Unsynced changes alone stay healthy: a restart would discard them.
        const status = supabase.replica.status();
        const ok = health.ok && status.error !== "conflict";
        return send(ok ? 200 : 503, { ...health, ok, supabase: status });
      }
      if (
        url.pathname === "/api/email/brevo-webhook" &&
        req.method === "POST"
      ) {
        if (
          !config.brevoWebhookSecret ||
          !equalSecret(
            bearerToken(req.headers.authorization),
            config.brevoWebhookSecret,
          )
        )
          throw new WorkspaceError("Webhook authentication required.", 403);
        let data;
        try {
          data = JSON.parse((await readBody(req, 65536)).toString("utf8"));
        } catch (error) {
          if (error.status) throw error;
          throw new WorkspaceError("Invalid email webhook.");
        }
        return send(
          200,
          workspace.emailWebhook(req.headers.authorization, data),
        );
      }
      if (
        url.pathname === "/api/email/unsubscribe" &&
        ["GET", "POST"].includes(req.method)
      ) {
        const unsubscribe = url.searchParams.get("token");
        const confirmed = req.method === "POST";
        const { kind } = workspace.emailUnsubscribe(unsubscribe, confirmed);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        );
        const title = confirmed
          ? "Email preference saved"
          : "Confirm unsubscribe";
        const form = confirmed
          ? ""
          : `<form method="post" action="/api/email/unsubscribe?token=${encodeURIComponent(unsubscribe)}"><button>Unsubscribe</button></form>`;
        return res.end(
          `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><h1>${title}</h1><p>${mentorEmailKinds[kind]}</p>${form}</html>`,
        );
      }
      const calendarRoute = /^\/api\/calendar\/([0-9a-f]{64})\.ics$/.exec(
        url.pathname,
      );
      if (req.method === "GET" && calendarRoute) {
        const selected = url.searchParams.get("session");
        const calendar = workspace.calendar(calendarRoute[1], selected);
        res.setHeader("Content-Type", "text/calendar; charset=utf-8");
        if (selected)
          res.setHeader(
            "Content-Disposition",
            'attachment; filename="synergy-session.ics"',
          );
        return res.end(calendar);
      }
      const fileRoute = /^\/api\/files\/([0-9a-f-]{36})$/.exec(url.pathname);
      const avatarRoute = /^\/api\/avatars\/([0-9a-f-]{36})$/.exec(
        url.pathname,
      );
      if (req.method === "GET" && avatarRoute) {
        const metadata = workspace.avatarFor(token, avatarRoute[1]);
        const bytes = await readUpload(
          metadata.id,
          "Profile photo unavailable.",
        );
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("Content-Security-Policy", "default-src 'none'");
        return res.end(bytes);
      }
      if (req.method === "GET" && fileRoute) {
        const metadata = workspace.fileFor(token, fileRoute[1]);
        const bytes = await readUpload(
          metadata.id,
          "File unavailable on the server. Please ask your partner to upload it again.",
        );
        res.setHeader("Content-Type", metadata.type);
        res.setHeader(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(metadata.name).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16))}`,
        );
        res.setHeader("Content-Security-Policy", "sandbox");
        return res.end(bytes);
      }
      if (req.method === "GET" && url.pathname === "/api/capabilities")
        return send(200, {
          demoMode: Boolean(config.demoMode),
          // Verification, password reset and sign-in alerts by email.
          emailAuth: config.emailProvider === "brevo" && !config.demoMode,
          googleClientId: config.googleClientId || "",
        });
      if (req.method === "GET" && url.pathname === "/api/account")
        return send(200, workspace.accounts.settings(token));
      if (req.method === "GET" && url.pathname === "/api/account/export") {
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="synergy-account.json"',
        );
        return send(200, workspace.accounts.export(token));
      }
      if (req.method === "GET" && url.pathname === "/api/state")
        return send(
          200,
          workspace.poll(
            token,
            url.searchParams.get("role") || undefined,
            url.searchParams.get("since"),
            url.searchParams.get("key"),
          ),
        );
      if (req.method !== "POST")
        return send(404, { error: "Endpoint unavailable." });
      if (
        req.headers.origin &&
        req.headers.origin !== `http://${req.headers.host}` &&
        req.headers.origin !== `https://${req.headers.host}` &&
        !config.allowedOrigins.includes(req.headers.origin)
      )
        return send(403, { error: "Use the same origin as the workspace." });
      if (url.pathname === "/api/upload") {
        const input = {
          role: url.searchParams.get("role"),
          activeRoomId: url.searchParams.get("room"),
          id: url.searchParams.get("milestone"),
        };
        workspace.authorizeUpload(token, input);
        const bytes = await readBody(req, config.maxFileBytes);
        let name;
        try {
          name = decodeURIComponent(req.headers["x-file-name"] || "");
        } catch {
          throw new WorkspaceError("Invalid file name.");
        }
        const metadata = { id: randomUUID(), ...inspectFile(name, bytes) };
        workspace.authorizeUpload(token, input, bytes.length);
        await storeUpload(metadata, bytes);
        try {
          return send(200, workspace.attachFile(token, input, metadata));
        } catch (error) {
          uploads.discard(metadata.id);
          throw error;
        }
      }
      if (!req.headers["content-type"]?.startsWith("application/json"))
        return send(415, { error: "Send JSON data." });
      const body = (
        await readBody(
          req,
          // Room for two photos: the startup logo and the founder's photo.
          url.pathname === "/api/profile" ? 14 * 1024 * 1024 : 65536,
        )
      ).toString("utf8");
      let input;
      try {
        input = JSON.parse(body || "{}");
      } catch {
        return send(400, { error: "Invalid JSON submission." });
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return send(400, { error: "Invalid submission." });
      if (
        ["/api/login", "/api/demo", "/api/signup"].includes(url.pathname) ||
        url.pathname.startsWith("/api/account/") ||
        url.pathname.startsWith("/api/auth/")
      ) {
        const email = attemptEmail(input);
        const limits = [
          [
            `${clientAddress(req, config.clientIpHeader, config.proxySecret)}:${url.pathname}`,
            authAttemptsPerMinute,
          ],
        ];
        if (email)
          limits.push([
            `email:${email}:${url.pathname}`,
            authAttemptsPerEmailPerMinute,
          ]);
        if (!allowAttempt(limits))
          return send(429, {
            error: "Too many sign-in attempts. Try again in a minute.",
          });
        if (url.pathname === "/api/demo")
          return send(
            200,
            await workspace.openDemoAsync(
              input.role,
              "email" in input || "password" in input
                ? {
                    email: input.email,
                    password: input.password,
                    confirmRoleSwitch: input.confirmRoleSwitch === true,
                  }
                : undefined,
            ),
          );
        if (url.pathname.startsWith("/api/account/")) {
          if (url.pathname === "/api/account/visibility")
            return send(
              200,
              workspace.accounts.visibility(token, input.visible),
            );
          if (url.pathname === "/api/account/block")
            return send(
              200,
              workspace.accounts.block(token, input.accountId, input.blocked),
            );
          await workspace.accounts.password(token, input.password);
          if (url.pathname === "/api/account/sessions/revoke")
            return send(200, workspace.accounts.revoke(token, input.id));
          if (url.pathname === "/api/account/delete") {
            if (input.confirmation !== "DELETE")
              throw new WorkspaceError(
                "Type DELETE to confirm account deletion.",
              );
            return send(200, workspace.accounts.delete(token));
          }
          return send(404, { error: "Endpoint unavailable." });
        }
        if (url.pathname === "/api/auth/verify")
          return send(200, workspace.verifyEmail(input.token));
        if (url.pathname === "/api/auth/resend")
          return send(200, workspace.resendVerification(token));
        if (url.pathname === "/api/auth/forgot")
          return send(200, workspace.requestPasswordReset(input.email));
        if (url.pathname === "/api/auth/reset")
          return send(
            200,
            await workspace.resetPasswordAsync(input.token, input.password),
          );
        if (url.pathname.startsWith("/api/auth/"))
          return send(404, { error: "Endpoint unavailable." });
        const result = await workspace.loginAsync(
          input,
          url.pathname === "/api/signup",
          { device: describeDevice(req.headers["user-agent"]) },
        );
        return send(200, result);
      }
      if (url.pathname === "/api/logout") {
        workspace.logout(token);
        return send(200, { ok: true });
      }
      if (url.pathname === "/api/profile") {
        workspace.authorizeProfile(token, input);
        // A save can carry a new startup logo (image) and, for founders, a
        // new photo of the founder (personImage).
        const fields = profilePhotoFields.filter(
          (key) =>
            (key === "image" || input.role === "founder") &&
            input.values?.[key]?.startsWith("data:"),
        );
        if (!fields.length) return send(200, workspace.act(token, input));
        const photos = [];
        for (const field of fields)
          photos.push({
            field,
            bytes: await inspectAvatar(input.values[field]),
          });
        // Authentication/ownership is checked again after asynchronous decoding.
        workspace.authorizeProfile(
          token,
          input,
          photos.reduce((sum, photo) => sum + photo.bytes.length, 0),
        );
        const avatars = {};
        const written = [];
        const discard = (keep) => {
          for (const metadata of written)
            if (!keep(metadata)) uploads.discard(metadata.id);
        };
        try {
          for (const { field, bytes } of photos) {
            const metadata = {
              id: randomUUID(),
              name: "profile.webp",
              type: "image/webp",
              size: bytes.length,
              field,
            };
            await storeUpload(metadata, bytes);
            written.push(metadata);
            avatars[field] = metadata;
          }
          const result = workspace.saveProfile(token, input, avatars);
          if (result.state.formErrors) discard(() => false);
          return send(200, result);
        } catch (error) {
          // A response/notification write can fail after the profile commit.
          // Keep bytes when the committed profile already references them.
          discard((metadata) => workspace.avatarStored(metadata.id));
          throw error;
        }
      }
      if (url.pathname === "/api/action")
        return send(200, workspace.act(token, input));
      return send(404, { error: "Endpoint unavailable." });
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.status >= 500) {
        operations.invalidate();
        logFailure("workspace_request_failed", error);
      }
      return send(error.status || 500, {
        error:
          error instanceof WorkspaceError
            ? error.message
            : "Could not save the workspace. Please try again.",
        fields: error.fields,
        ...(error instanceof WorkspaceError ? error.data : undefined),
      });
    }
  };
  // Resolves true once every saved change has reached Supabase (or at once
  // without Supabase), false when the wait timed out.
  api.close = () => {
    workspace.close();
    return supabase ? supabase.replica.flush() : Promise.resolve(true);
  };
  api.runOperations = () => {
    operations.tick();
    return workspace
      .runMaintenance()
      .catch((error) => logFailure("workspace_maintenance_failed", error));
  };
  return api;
}

export function workspacePlugin() {
  let starting;
  const install = async (server) => {
    starting ||= startApi();
    const api = await starting;
    server.middlewares.use(api);
    const timer = setInterval(() => {
      api.runOperations();
    }, 60000);
    timer.unref();
    server.httpServer?.once("close", () => {
      clearInterval(timer);
      api.close();
    });
  };
  return {
    name: "synergy-workspace",
    configureServer: install,
    configurePreviewServer: install,
  };
}
