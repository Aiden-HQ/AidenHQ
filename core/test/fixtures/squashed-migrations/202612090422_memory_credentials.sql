-- A remembered fact never carries a credential or how to use one (core/src/memory/index.ts CREDENTIAL refuses them from now
-- on, with the same patterns): the live ones taught later runs a raw JSON-RPC call around their own tools with the box's token.
update core.memory set forgotten_at = now()
 where forgotten_at is null
   and (fact ~ '(\[secret\]|\m([A-Z][A-Z0-9_]*_)?API_KEY\M|\m[A-Z][A-Z0-9_]*_(TOKEN|SECRET|PASSWORD)\M)'
     or fact ~* '(\mbearer\M|authorization\s*:|\mx-[a-z-]*key\M)'
     or src ~ '(\[secret\]|\m([A-Z][A-Z0-9_]*_)?API_KEY\M|\m[A-Z][A-Z0-9_]*_(TOKEN|SECRET|PASSWORD)\M)'
     or src ~* '(\mbearer\M|authorization\s*:|\mx-[a-z-]*key\M)');
