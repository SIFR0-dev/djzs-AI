/**
 * The wallet library on djzs.ai (site/assets/vendor/viem-*.js): the code that runs on the page that asks a wallet to sign.
 * Offline, no key, no browser.
 *
 *   - the committed file is, byte for byte, what this repo's viem builds to, and its name carries its own hash;
 *   - it offers exactly the functions the pages use, and nothing in it can call the network or run text as code;
 *   - it gives the published answers to published test vectors, so this does not rest on viem agreeing with itself.
 *
 * Run from djzs-trust-mcp/:   npx tsx test/site-viem.test.mjs
 */
import { createHash } from "node:crypto"
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { NAMES, differences, make } from "../scripts/site-viem.mjs"

const SITE = fileURLToPath(new URL("../../site/", import.meta.url))
const read = (f) => readFileSync(path.join(SITE, f), "utf8")

let n = 0
const failures = []
function check(label, ok, detail) {
  n++
  if (ok) console.log(`  ok   ${label}`)
  else { failures.push(label); console.error(`  FAIL ${label}${detail ? ` :: ${String(detail).slice(0, 400)}` : ""}`) }
}
const throws = (f) => { try { f(); return false } catch { return true } }

console.log("1. the file is ours")
const wrong = await differences()
check("the committed file, its license texts and both pages match a fresh build", wrong.length === 0, `${wrong.join("; ")}. In djzs-trust-mcp/ run: node scripts/site-viem.mjs, then commit what it writes`)
const { file, packages } = await make()
const again = await make()
check("building twice gives the same file", again.file === file)
const code = read(`assets/vendor/${file}`)
check("its name carries its own SHA-256", file.split(".").at(-2) === createHash("sha256").update(code).digest("hex").slice(0, 12), file)
check("three packages, all MIT, each with its license text", packages.length === 3 && packages.every((p) => p.license === "MIT" && new RegExp(`^${p.name} ${p.version}\\n\\n(The )?MIT License`, "m").test(read("assets/vendor/LICENSES.txt"))), JSON.stringify(packages.map((p) => [p.name, p.version, p.license])))

console.log("2. it holds what the pages use, and no more")
const home = read("index.html"), verify = read("verify.html")
const split = (s) => s.split(",").map((x) => x.trim()).filter(Boolean)
const used = [...home.matchAll(/const \{([^}]+)\} = await viem\(\)/g)].flatMap((m) => split(m[1])).concat(split(/import \{([^}]+)\} from "\/assets\/vendor\//.exec(verify)?.[1] ?? ""))
check("the functions the two pages use are exactly the ones it offers", JSON.stringify([...new Set(used)].sort()) === JSON.stringify([...NAMES].sort()), `pages: ${[...new Set(used)].sort()} :: offered: ${NAMES}`)
check("the home page reaches it in no other way", (home.match(/viem\(\)/g) ?? []).length === home.match(/await viem\(\)/g).length + 1 && (home.match(/import\(/g) ?? []).length === 1, home.match(/import\([^)]*\)/g)?.join(" "))
const reach = code.match(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\s*\(|\beval\s*\(|\bFunction\s*\(|localStorage|sessionStorage|\bdocument\.|\bwindow\.|\blocation\./g)
check("nothing in it can call the network, read the page, or run text as code", reach === null, reach?.join(" "))
const rule = /^\/assets\/vendor\/viem-\*\n((?:  .*\n)+)/m.exec(read("_headers"))?.[1] ?? ""
check("browsers may keep it for good, and the shorter /assets/* rule is taken off first", /^  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n$/.test(rule), rule)

console.log("3. published answers")
const dir = mkdtempSync(path.join(tmpdir(), "site-viem-"))
copyFileSync(path.join(SITE, "assets/vendor", file), path.join(dir, "viem.mjs"))
const v = await import(pathToFileURL(path.join(dir, "viem.mjs")).href)
rmSync(dir, { recursive: true, force: true })
check("it exports those functions and nothing else", JSON.stringify(Object.keys(v).sort()) === JSON.stringify([...NAMES].sort()), Object.keys(v))
check("keccak256 of nothing", v.keccak256("0x") === "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")
const EIP55 = ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb"]
check("addresses: the four examples in EIP-55", EIP55.every((a) => v.getAddress(a.toLowerCase()) === a))
check("addresses: one character short, or one letter past f, is refused", throws(() => v.getAddress(EIP55[0].slice(0, -1))) && throws(() => v.getAddress(EIP55[0].slice(0, -1) + "g")))
const person = [{ name: "name", type: "string" }, { name: "wallet", type: "address" }]
const mail = {
  domain: { name: "Ether Mail", version: "1", chainId: 1, verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" }, primaryType: "Mail",
  types: { Person: person, Mail: [{ name: "from", type: "Person" }, { name: "to", type: "Person" }, { name: "contents", type: "string" }] },
  message: { from: { name: "Cow", wallet: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" }, to: { name: "Bob", wallet: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" }, contents: "Hello, Bob!" },
}
check("signing hash: the worked example in EIP-712", v.hashTypedData(mail) === "0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2")
const transfer = v.parseAbi(["function transfer(address to, uint256 amount) returns (bool)"])
check("contract calls: ERC-20 transfer encodes to its well-known selector, and its answer decodes", v.encodeFunctionData({ abi: transfer, functionName: "transfer", args: [EIP55[0], 2_000_000n] }) === `0xa9059cbb${"0".repeat(24)}${EIP55[0].slice(2).toLowerCase()}${(2_000_000).toString(16).padStart(64, "0")}` && v.decodeFunctionResult({ abi: transfer, functionName: "transfer", data: `0x${"0".repeat(63)}1` }) === true)
check("packed and ABI data", v.encodePacked(["uint8", "string"], [7, "ab"]) === "0x076162" && v.decodeAbiParameters([{ type: "uint256" }], `0x${"0".repeat(63)}9`)[0] === 9n)

console.log(`\n${n - failures.length}/${n} checks passed`)
if (failures.length) { console.error(`SITE-VIEM: FAIL (${failures.length})`); process.exit(1) }
console.log("SITE-VIEM: PASS")
