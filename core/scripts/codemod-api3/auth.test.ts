import { describe, expect, test } from "bun:test";
import { authKind } from "../../src/modhost/api3/auth.ts";

const before = `connections:
  plain:
    transport: { kind: http, base: https://x.example.com, auth: none }
  blocknone:
    transport:
      kind: http
      base: https://x.example.com
      auth: none
  signin:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth:
        # How the owner signs in.
        oauth:
          register: preregistered
          client:
            id_secret: x_client_id
          # The groups the picker shows.
          scopes:
            always: [read]
        # After the sign-in.
    tools: { read: [a] }
  flowsignin:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth: { oauth: { register: dynamic, scopes: { always: [] } } }
  blockflow:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth:
        oauth: { register: dynamic, scopes: { always: [] } } # dynamic
  key:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        # The key's header.
        header: authorization
        secret: x_key
        prefix: "Bearer "
  map:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        header: authorization
        secret_map: x_apps
        field: token
  bot:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        path_token: x_bot
        reads: [getMe]
  borrowed:
    transport: { kind: http, base: https://x.example.com, auth: { credential: signin } }
  worker:
    transport: { kind: worker }
`;

const after = `connections:
  plain:
    transport: { kind: http, base: https://x.example.com, auth: { kind: none } }
  blocknone:
    transport:
      kind: http
      base: https://x.example.com
      auth: { kind: none }
  signin:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth:
        # How the owner signs in.
        kind: oauth
        register: preregistered
        client:
          id_secret: x_client_id
        # The groups the picker shows.
        scopes:
          always: [read]
        # After the sign-in.
    tools: { read: [a] }
  flowsignin:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth: { kind: oauth, register: dynamic, scopes: { always: [] } }
  blockflow:
    transport:
      kind: mcp
      url: https://mcp.example.com
      auth:
        kind: oauth # dynamic
        register: dynamic
        scopes: { always: [] }
  key:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        kind: header
        # The key's header.
        header: authorization
        secret: x_key
        prefix: "Bearer "
  map:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        kind: secret_map
        header: authorization
        secret_map: x_apps
        field: token
  bot:
    transport:
      kind: http
      base: https://x.example.com
      auth:
        kind: path_token
        path_token: x_bot
        reads: [getMe]
  borrowed:
    transport: { kind: http, base: https://x.example.com, auth: { kind: credential, credential: signin } }
  worker:
    transport: { kind: worker }
`;

describe("auth-kind", () => {
  test("every old auth form names its kind, oauth's fields lifted, comments and styles kept", () => {
    expect(authKind.run(before)).toBe(after);
  });
  test("a manifest already in the new form is left alone", () => {
    expect(authKind.run(after)).toBe(after);
  });
});
