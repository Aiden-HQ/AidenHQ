// One sample of each vendor token shape (kinds' maskVendorTokens): every masker of free text hides all of them.
export const repeatTo = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
export const VENDOR_TOKEN_SAMPLES = [
  `-----BEGIN RSA PRIVATE KEY-----\n${repeatTo("MIIabc", 40)}\n-----END RSA PRIVATE KEY-----`,
  `PrivateKey = ${repeatTo("aB3+", 43)}=`,
  `PresharedKey = ${repeatTo("aB3/", 43)}=`,
  `sk-ant-${repeatTo("api03x", 30)}`,
  `sk-or-${repeatTo("v1abc", 30)}`,
  `sk-proj-${repeatTo("Ab9_", 40)}`,
  `gho_${repeatTo("a1B2c3", 36)}`,
  `github_pat_${repeatTo("11Abc_", 60)}`,
  `xoxb-${repeatTo("123-ab", 30)}`,
  `xapp-${repeatTo("1-A0B-", 30)}`,
  `ASIA${repeatTo("ABC234", 16)}`,
  `AIza${repeatTo("Sy-x_9", 35)}`,
  `ahqs_${repeatTo("Ab9-x_", 40)}`,
  `eyJ${repeatTo("hbGci", 20)}.eyJ${repeatTo("zdWIi", 20)}.${repeatTo("sIgN_", 20)}`,
  `1234567890:AA${repeatTo("Hk-x_9", 33)}`,
];
