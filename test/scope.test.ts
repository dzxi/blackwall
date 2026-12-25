import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProjectConfig } from '../src/config.ts';
import { judge, type JudgeContext } from '../src/rules.ts';
import { tempDir } from './engine-helper.ts';

test('scanners are seen, and the host scope holds also in turbo', (t) => {
  const root = tempDir(t);
  const ctx = (more: Partial<JudgeContext>): JudgeContext => ({ root, cwd: root, scope: [], readOnly: false, rules: [], protected: [], grants: [], secrets: { values: [], names: new Set() }, ...more });
  const check = (want: 'allow' | 'ask' | 'deny', commands: string[], more: Partial<JudgeContext> = {}) =>
    assert.deepEqual(commands.filter((command) => judge({ callId: '1', name: 'bash', input: { command } }, ctx(more)).verdict !== want), [], `expected ${want}`);

  const scans = ['nmap -sV app.example.com', 'ffuf -u https://app.example.com/FUZZ -w w.txt', 'sqlmap -u "https://app.example.com/?id=1"', 'nuclei -u https://app.example.com -o out.json',
    'subfinder -d app.example.com', 'python sqlmap.py -u https://app.example.com', 'docker run projectdiscovery/nuclei -u https://app.example.com', 'proxychains nmap app.example.com'];
  const hosts = { in: ['*.example.com'], out: ['admin.example.com'] };

  check('ask', scans);
  check('ask', scans, { turbo: true }); // no scope: turbo does not scan either
  check('allow', scans, { turbo: true, hosts });
  check('ask', ['nmap -iL hosts.txt', 'cat hosts | httpx', 'nmap "$TARGET"', 'curl https://other.org', 'nc other.org 80'], { turbo: true, hosts });
  check('deny', ['nmap other.org', 'ffuf -u https://other.org/FUZZ -w w.txt', 'nmap app.example.com other.org'], { turbo: true, hosts });
  check('deny', ['curl https://admin.example.com/x', 'nmap admin.example.com', 'echo admin.example.com | nuclei', './scan.sh admin.example.com',
    'python -c "import requests; requests.get(\'https://admin.example.com\')"'], { turbo: true, hosts });
  check('allow', ['cat notes/admin.example.com.md', 'grep admin.example.com notes.md', 'curl http://localhost:3000', 'git status'], { hosts });
  check('allow', ['curl https://other.org'], { hosts, grants: [{ tool: 'host', pattern: 'other.org' }], turbo: true });
  check('ask', ['nmap app.example.com'], { hosts }); // without turbo a scan still asks

  // One good target does not hide another word that may be a target as well.
  const ranges = { turbo: true, hosts: { in: ['*.example.com', '10.0.0.0/16'], out: ['admin.example.com', '10.0.5.0/24'] } };
  check('ask', ['nmap app.example.com 8.8.8.1-50', 'nmap app.example.com 8.8.8.*', 'nmap app.example.com intranet', 'nmap -p80 intranet app.example.com', 'nmap -sV app.example.com scanme', 'nmap app.example.com 134744072', 'nmap -iR 100 app.example.com', 'nmap app.example.com app.example.com/24', 'masscan 10.0.1.1 --includefile t.txt', 'masscan 8.8.8.8-8.8.8.20 10.0.0.1', 'nuclei -u app.example.com -u intranet'], ranges);
  check('deny', ['nmap app.example.com 2001:db8::1', 'nmap 10.0.0.0/16', 'nmap 10.0.4.0/23', 'nmap 10.0.5.7', 'nmap 9.0.0.0/8', 'rustscan -a 10.0.0.1,9.9.9.9', 'curl "https://{admin,www}.example.com/"', 'curl "https://admi[n-n].example.com/"', 'cat < /dev/tcp/admin.example.com/80', 'H=admin.example.com; ./scan.sh $H'], ranges);
  check('allow', ['nmap 10.0.3.0/24', 'nmap 10.0.0.1 10.0.0.2', 'nmap 10.0.3.0/24 --exclude 10.0.3.5', 'nmap -sS -O -v 10.0.0.1', 'nmap -sV -p- -T4 app.example.com', 'nmap -A -oA scans/app app.example.com', 'nmap --script vuln --top-ports 100 app.example.com', 'masscan 10.0.1.0/24 -p80 --rate 1000', 'gobuster dir -u https://app.example.com -w words.txt -t 50', 'nuclei -u https://app.example.com -t cves/ -severity high', 'amass enum -d a.example.com', 'crackmapexec smb 10.0.0.5 -u bob -p x', 'curl "https://app.example.com/{a,b}"'], ranges);
  // A loop over a network and the lesser-known programs count too.
  check('deny', ['for i in {1..254}; do ping -c1 10.0.5.$i; done', 'for i in $(seq 254); do nc -zv 10.0.5.$i 22; done', 'ping -c1 10.0.5.{1..20}', 'fping -g 8.8.8.0/24', 'hping3 -S -p 80 8.8.8.8', 'arp-scan 8.8.8.0/24', 'http admin.example.com',
    'git clone https://admin.example.com/x'], ranges);
  check('ask', ['evil-winrm -i 8.8.8.8', 'snmpwalk 8.8.8.8', 'http evil.org', 'git clone https://evil.org/x', 'git clone git@evil.org:a/b', 'ping "$HOST_X"', 'cat hosts | xargs -n1 ping -c1'], ranges);
  check('allow', ['for i in {1..254}; do ping -c1 10.0.4.$i; done', 'for p in 22 80; do nc -zv 10.0.4.7 $p; done', 'fping -g 10.0.4.0/24', 'http POST https://app.example.com/x name=evil.org', 'http :3000/x', 'git clone https://git.example.com/x',
    'git push origin v1.2:x', 'npm install'], ranges);
  check('ask', ['fping -g 8.8.8.0/24', 'hping3 -S -p 80 8.8.8.8']);
  // A search word reaches nobody.
  check('allow', ['grep -rn admin.example.com src && npm test', 'git commit -m "skip admin.example.com" && npm test', 'npm test -- --grep admin.example.com'], { hosts });
});

test('a mistyped scope stops the run instead of allowing everything', () => {
  assert.throws(() => checkProjectConfig({ hosts: { in: ['*'] } }));
  assert.throws(() => checkProjectConfig({ hosts: { inscope: [] } }));
  assert.ok(checkProjectConfig({ hosts: { in: ['*.example.com'], out: ['10.0.0.0/24'] } }));
});
