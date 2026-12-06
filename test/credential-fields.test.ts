// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { isCredentialLiteral } from '../src/credential-fields.js';
import {
  CREDENTIAL_KEY_BEFORE,
  credentialKeyValue,
  namesPasswordUiAction,
} from '../src/credential-keys.js';
import { DEFAULT_RECOGNIZERS } from '../src/defaults.js';
import { runRecognizers } from '../src/recognizers.js';
import { PiiVault } from '../src/vault.js';

// Fake values, built from parts so the source holds no credential for the
// secret scanner to flag.
const password = ['hunter', '2-', 'Fake9'].join('');
const token = ['fakeTok', '0123456789', 'abcdefXYZ'].join('');

const fields = DEFAULT_RECOGNIZERS.filter(
  (r) => r.id === 'core:password-field' || r.id === 'core:token-field',
);

/** The texts the field recognizers mask in `text`. */
function masked(text: string): string[] {
  return runRecognizers(text, fields, []).map((s) => s.text);
}

describe('credentialKeyValue', () => {
  it('reads a key by its last words, whatever the case and separators', () => {
    for (const key of ['password', 'DB_PASSWORD', 'dbPassword', 'spring.datasource.password']) {
      expect(credentialKeyValue(key), key).toBe('password');
    }
    for (const key of ['passwd', 'smtp_pass', 'pwd', 'gpg-passphrase']) {
      expect(credentialKeyValue(key), key).toBe('password');
    }
    for (const key of ['api_key', 'x-api-key', 'apiKey', 'APIKEY', 'jwt_secret', 'user_token']) {
      expect(credentialKeyValue(key), key).toBe('token');
    }
    for (const key of ['auth', 'session_id', 'sessionId', 'aws_secret_key', 'credentials']) {
      expect(credentialKeyValue(key), key).toBe('token');
    }
  });

  it('reads a lower-case key run together from its words (adminpassword, clientsecret)', () => {
    for (const key of ['adminpassword', 'dbpassword', 'ADMINPASSWORD', 'db_rootpasswd']) {
      expect(credentialKeyValue(key), key).toBe('password');
    }
    for (const key of ['clientsecret', 'accesstoken', 'authtoken', 'x-authtoken', 'awssecretkey']) {
      expect(credentialKeyValue(key), key).toBe('token');
    }
  });

  it('leaves ordinary words that contain a credential word, and run-together text or page keys', () => {
    for (const key of [
      'compass',
      'bypass',
      'passport',
      'tokenizer',
      'secretary',
      'monkey',
      'oauth',
      'labelpassword',
      'nextpagetoken',
      'pagetoken',
    ]) {
      expect(credentialKeyValue(key), key).toBeNull();
    }
  });

  it('reads a key whose password word follows an interface action as a password key that may name a control', () => {
    for (const key of [
      'changepassword',
      'resetpassword',
      'showpassword',
      'change_password',
      'resetPassword',
      'forgot-password',
      'ADMIN_RESET_PASSWORD',
    ]) {
      expect(credentialKeyValue(key), key).toBe('password');
      expect(namesPasswordUiAction(key), key).toBe(true);
    }
    for (const key of ['password', 'new_password', 'reset_token', 'password_reset_token']) {
      expect(namesPasswordUiAction(key), key).toBe(false);
    }
    for (const key of [
      'reset_token',
      'resetToken',
      'remember_token',
      'password_reset_token',
      'hide_secret',
      'toggle_api_key',
      'toggleSecret',
    ]) {
      expect(credentialKeyValue(key), key).toBe('token');
    }
    for (const key of [
      'newpassword',
      'new_password',
      'old_password',
      'current_password',
      'confirm_password',
      'exchange_password',
    ]) {
      expect(credentialKeyValue(key), key).toBe('password');
    }
  });

  it('leaves keys that only name a credential elsewhere, or not at all', () => {
    for (const key of ['pass', 'PASS', 'PWD', 'OLDPWD', 'bypass', 'compass', 'password_hash']) {
      expect(credentialKeyValue(key), key).toBeNull();
    }
    for (const key of ['primary_key', 'key', 'token_type', 'author', 'authorization', 'user_id']) {
      expect(credentialKeyValue(key), key).toBeNull();
    }
    for (const key of ['label_new_password', 'title_change_password', 'error_wrong_password']) {
      expect(credentialKeyValue(key), key).toBeNull();
    }
    for (const key of [
      'sid',
      'account_sid',
      'next_page_token',
      'pageToken',
      'continuation_token',
    ]) {
      expect(credentialKeyValue(key), key).toBeNull();
    }
    expect(credentialKeyValue('cursor_token')).toBeNull();
  });
});

describe('CREDENTIAL_KEY_BEFORE (the UUID filter)', () => {
  it('matches the vocabulary the UUID filter has always used', () => {
    for (const before of [
      'HEROKU_API_KEY=',
      '  "client_secret": "',
      'Authorization: Bearer ',
      'X-Auth-Token: ',
      "password => '",
      'monkey=',
      'credentials: ',
    ]) {
      expect(CREDENTIAL_KEY_BEFORE.test(before), before).toBe(true);
    }
  });

  it('takes no session words: a UUID after them is a session id', () => {
    for (const before of ['session_id: ', 'sessionid=', 'sid=', 'gpg_passphrase=', 'request id ']) {
      expect(CREDENTIAL_KEY_BEFORE.test(before), before).toBe(false);
    }
  });
});

describe('isCredentialLiteral', () => {
  it('takes literals', () => {
    for (const v of [password, token, 's3cr3tPass', '/Ab3dE9fG7hJ2kL5mN8pQ', 'Pa55:word']) {
      expect(isCredentialLiteral(v), v).toBe(true);
    }
  });

  it('refuses references, calls, placeholders, types, paths, URLs and UUIDs', () => {
    for (const v of [
      '${DB_PASSWORD}',
      '$PGPASSWORD',
      '%(password)s',
      '{{ secrets.TOKEN }}',
      '<password>',
      '[[SECRET_1]]',
      '⟦pw⟧',
      '****',
      '@Value',
      '!vault',
      'getpass()',
      'config.db.password',
      'process.env.API_TOKEN',
      'os.environ[',
      'request.form[',
      'DB_PASSWORD',
      'hashedPassword',
      'new_password',
      'xxxxxx',
      'your_password_here',
      'changeme',
      'String',
      'null',
      'Optional?',
      './secrets/db.txt',
      '~/.aws/credentials',
      'C:\\secrets\\db.txt',
      '/run/secrets/db_password',
      '/Library/Keychains/App.db',
      'https://vault.example/v1/db',
      '42721e36-cd98-43e0-945c-b0e97f58532e',
    ]) {
      expect(isCredentialLiteral(v), v).toBe(false);
    }
  });
});

describe('core:password-field and core:token-field', () => {
  it('mask a password after a password-named key, the value only', () => {
    for (const text of [
      `db_password=${password}`,
      `DB_PASSWORD="${password}"`,
      `  "passwd": "${password}",`,
      `# passwd = ${password}`,
      `spring.datasource.password: ${password}`,
      `mysql --password ${password} -u root`,
      `mysql --password=${password}`,
      `$config['smtp_pass'] = '${password}';`,
    ]) {
      expect(masked(text), text).toEqual([password]);
    }
  });

  it('read a quoted value up to its first & # ; , ) } ] < >, so a key=value pair inside is found', () => {
    const tok = ['AbCd1234', '567890abcdef'].join('');
    const pw = ['Hunter2', 'xyz'].join('');
    const cases: [string, string[]][] = [
      [`{"nextPageToken":"CAE&access_token=${tok}"}`, [tok]],
      [`{"page_token":"p2&token=${tok}"}`, [tok]],
      [`{"bypass":"/login?u=a&password=${pw}"}`, [pw]],
      [`db_password='%s&db_password=${pw}'`, [pw]],
      [`"password":"*****&password=${pw}"`, [pw]],
      [`password="Tr0ub4dor&(3)x&password=${pw}"`, ['Tr0ub4dor', pw]],
      [`{"next_token":"https://api.example/v1?x=1&access_token=${tok}"}`, [tok]],
    ];
    for (const [text, values] of cases) {
      expect(masked(text), text).toEqual(values);
    }
    // The pair's value gets a vault entry of its own, and so does the
    // value as read up to its first such character: a later echo of
    // either is masked.
    const vault = new PiiVault();
    const id = vault.createSession();
    const mask = (t: string) =>
      vault.sanitize(t, runRecognizers(t, DEFAULT_RECOGNIZERS, []), id).sanitized;
    const inner = ['Tr0ub4', 'dor3x'].join('');
    const first = mask(`{"secret":"Hunter22x&password=${inner}"}`);
    expect(first.startsWith('{"secret":"Hunter22x&password={{PII_SECRET_0_')).toBe(true);
    expect(mask(`login with ${inner}`).startsWith('login with {{PII_SECRET_0_')).toBe(true);
    const tokenEcho = mask(`{"password":"Xy9Kq2&token=${tok}"}`);
    expect(tokenEcho.match(/\{\{PII_/g)).toHaveLength(2);
    expect(mask(`echo ${tok}`)).not.toContain(tok);
    const head = ['Ab1cdefghij', 'klmnop2'].join('');
    const rest = ['Zb9cdefghij', 'klmnop3'].join('');
    mask(`{"token":"${head},${rest}"}`);
    expect(mask(`X-Api: ${head}`)).not.toContain(head);
    const pwHead = ['Hunter', '22x'].join('');
    mask(`DB_PASSWORD="${pwHead};"`);
    expect(mask(`psql with ${pwHead} now`)).not.toContain(pwHead);
    // A userinfo password or a symmetric key inside keeps its own entry.
    const dbPw = ['Tr0ub', '4dor9'].join('');
    const aesKey = ['Q2hhbmdl', 'TWVQbGVh', 'c2UxMjM0', 'NTY3ODkw', 'QUJDREVG', 'R0g='].join('');
    mask(`{"secret":"${head}&dsn=postgres://u:${dbPw}@db/x"}`);
    expect(mask(`psql -W ${dbPw}`)).not.toContain(dbPw);
    mask(`{"secret":"${head}&aes_key=${aesKey}"}`);
    expect(mask(`key ${aesKey}`)).not.toContain(aesKey);
  });

  it('mask a password that only starts like a placeholder (my, the, your, some)', () => {
    for (const value of ['mydog1990x', 'Theodore1987', 'mypassword123', 'someone-42x']) {
      expect(masked(`DB_PASSWORD=${value}`), value).toEqual([value]);
      expect(masked(`password = "${value}"`), value).toEqual([value]);
    }
    for (const value of ['your_password', 'my-token', 'yourApiKey', 'your_db_password']) {
      expect(masked(`password: ${value}`), value).toEqual([]);
    }
    // A - after the first word makes a passphrase, not a placeholder.
    for (const value of ['my-super-secret', 'your-db-password', 'my-own-secret', 'your-api-key']) {
      expect(masked(`password=${value}`), value).toEqual([value]);
    }
  });

  it('mask a password that only ends in a credential word, or holds other words', () => {
    for (const value of [
      'mymonkey',
      'mywhiskey',
      'TheBypass',
      'my1990pass',
      'somekey',
      'my-old-pass',
    ]) {
      expect(masked(`password: ${value}`), value).toEqual([value]);
    }
    for (const value of [
      'mypassword',
      'YOUR_PASSWORD',
      'the_secret_here',
      'your_own_secret',
      'your_token_goes_here',
    ]) {
      expect(masked(`password: ${value}`), value).toEqual([]);
    }
  });

  it('mask the value after a lower-case key run together', () => {
    for (const text of [`adminpassword=${password}`, `dbpassword: ${password}`]) {
      expect(masked(text), text).toEqual([password]);
    }
    for (const text of [
      `clientsecret=${token}`,
      `accesstoken: ${token}`,
      `"authtoken": "${token}"`,
    ]) {
      expect(masked(text), text).toEqual([token]);
    }
    for (const text of [
      `compass: ${password}`,
      `bypass=${password}`,
      `passport: ${password}`,
      `tokenizer=${token}`,
      `secretary: ${token}`,
    ]) {
      expect(masked(text), text).toEqual([]);
    }
  });

  it('mask the argument after a bare --password flag, even a flag, as before 0.6.0', () => {
    // `--username` cannot be told from a password that starts with `--`.
    expect(masked('psql --password --username admin')).toEqual(['--username']);
    const dashedBare = ['--hunter', '2'].join('');
    expect(masked(`tool --password ${dashedBare}`)).toEqual([dashedBare]);
    expect(masked(`mysql --password ${password} -u root`)).toEqual([password]);
    // A quoted argument is a value, whatever it starts with.
    const dashedPw = ['--hunter', '2-x'].join('');
    expect(masked(`mysqldump --password "${dashedPw}" db`)).toEqual([dashedPw]);
    const dashedTok = ['--abc123', 'def456ghi789'].join('');
    expect(masked(`curl --token "${dashedTok}"`)).toEqual([dashedTok]);
    // A value that only starts with a dash is still a value.
    const dashed = ['-Xy9', 'secret', 'Q'].join('');
    expect(masked(`tool --password ${dashed}`)).toEqual([dashed]);
  });

  it('leave only a state word after an interface-action password key readable', () => {
    for (const text of ['showpassword: visible', 'show_password: Disabled']) {
      expect(masked(text), text).toEqual([]);
    }
    // A caption of words is masked, as before 0.6.0: it cannot be told from
    // a passphrase.
    expect(masked('forgotPassword: "Forgot password?"')).toEqual(['Forgot']);
    const phrase = ['Correct', 'Horse', 'Battery', 'Staple'].join(' ');
    expect(masked(`"forgotPassword": "${phrase}"`)).toEqual(['Correct']);
    // Any other value may be the password, as before these keys were read as controls.
    const amp = ['Tr0ub', '4dor'].join('');
    expect(masked(`RESET_PASSWORD=${amp}&3`)).toEqual([amp]);
    for (const text of [
      `ADMIN_RESET_PASSWORD=${password}`,
      `export CHANGE_PASSWORD="${password}"`,
      `reset_password: ${password}`,
      `{"resetPassword":"${password}"}`,
      `change_password=${password}`,
      `changePassword: ${password} and more`,
    ]) {
      expect(masked(text), text).toEqual([password]);
    }
    expect(masked('resetpassword: Resetting')).toEqual(['Resetting']);
    // An unclosed quote, a password with blanks, a blank before the closing
    // quote: not a caption.
    const pw = ['Xy9Kq2', 'Lm'].join('');
    for (const text of [
      `RESET_PASSWORD="${pw}`,
      `reset_password: '${pw}`,
      `change_password = "${pw}`,
      `RESET_PASSWORD="${pw}! now"`,
      `change_password: "${pw} horse battery"`,
      `forgot_password='${pw} '`,
      `change_password: "Change ${pw}"`,
    ]) {
      expect(masked(text), text).toHaveLength(1);
    }
    expect(masked('reset_password: "Réinitialiser le mot"')).toEqual(['Réinitialiser']);
    // `remember` is no interface action: a remembered password is one,
    // masked as after `password`.
    const saved = ['correct', 'horse'].join(' ');
    const asPassword = masked(`password: "${saved}"`);
    expect(asPassword).toHaveLength(1);
    for (const text of [`remember_password: "${saved}"`, `rememberPassword = "${saved}"`]) {
      expect(masked(text), text).toEqual(asPassword);
    }
    for (const text of [`newpassword=${password}`, `new_password: ${password}`]) {
      expect(masked(text), text).toEqual([password]);
    }
    for (const text of [
      `remember_token: ${token}`,
      `reset_token=${token}`,
      `"resetToken": "${token}"`,
      `password_reset_token=${token}`,
      `hide_secret: ${token}`,
      `toggle_api_key=${token}`,
    ]) {
      expect(masked(text), text).toEqual([token]);
    }
  });

  it('mask a token after a token-named key', () => {
    for (const text of [
      `apikey: ${token}`,
      `jwt_secret=${token}`,
      `"user_token"=>"${token}"`,
      `access_token='${token}'`,
      `X-Api-Key: ${token}`,
      `const clientSecret = "${token}";`,
      `session_id=${token}`,
    ]) {
      expect(masked(text), text).toEqual([token]);
    }
  });

  it('leave references, placeholders, types and short values readable', () => {
    for (const text of [
      'export DB_PASSWORD=${DB_PASSWORD}',
      'password: string',
      'password = os.environ["DB_PASSWORD"]',
      'password = getpass.getpass()',
      'password: hashedPassword,',
      'password: <password>',
      'password: ****',
      'password: changeme',
      'password: abc12',
      'password_file: /run/secrets/db',
      'token: ${{ secrets.GITHUB_TOKEN }}',
      'api_key: abcdefghijklmnopqrstu',
      'session_id: 42721e36-cd98-43e0-945c-b0e97f58532e',
      'auth: https://auth.example/oauth2/token',
      `label_new_password = "${password}"`,
      'DB_PASSWORD=⟦pw⟧',
      `sid: S-1-5-21-3623811015-3361044348-${'30300820'}-1013`,
      `next_page_token: ${token}`,
      `"nextPageToken": "${token}"`,
      `continuation_token=${token}`,
    ]) {
      expect(masked(text), text).toEqual([]);
    }
  });

  it('leave timestamps after a token or session key and secret manager names readable, not after other credential keys', () => {
    for (const text of [
      'session: 2024-01-01T10:00:00Z',
      'session_token: 2024-01-01T10:00:00.123+02:00',
      'access_token=2024-01-01T10:00:00Z',
      'accesstoken: 2024-01-01T10:00:00Z',
      'sessiontoken=2024-01-01T10:00:00Z',
      '"resetToken": "2024-01-01T10:00:00Z"',
      '"session": "2024-01-01 10:00:00"',
      '"secret": "projects/123/secrets/db-password/versions/1"',
      'secret: projects/my-project/secrets/api-token',
      `token_secret: arn:aws:secretsmanager:eu-west-1:${'123456789012'}:secret:db-AbC123`,
    ]) {
      expect(masked(text), text).toEqual([]);
    }
    expect(masked('secret: arn:aws:s3:::backups-2024/db')).toEqual([]);
    // Between quotes, all the value holds must have that shape: main's
    // reading, up to the first `&`, stays masked when more follows.
    const stampHead = '2024-01-01T10:00:00Z';
    expect(masked(`session_token="${stampHead}&x=1"`)).toEqual([stampHead]);
    const nameHead = 'projects/123/secrets/db-password/versions/1';
    expect(masked(`"secret": "${nameHead}&token=${token}"`)).toEqual([nameHead, token]);
    expect(masked('resetPassword="visible&x=Hunter22"')).toEqual(['visible']);
    expect(masked("showPassword='visible'")).toEqual([]);
    // After any other credential key a timestamp may be the credential.
    const stamp = '2024-01-01T10:00:00Z';
    for (const key of [
      'secret',
      'client_secret',
      'api_key',
      'x-api-key',
      'auth',
      'credentials',
      'hide_secret',
      'sessionid',
    ]) {
      expect(masked(`${key}: ${stamp}`), key).toEqual([stamp]);
    }
    // A date after a password key can be the password.
    for (const date of ['1987-06-21', '2019-03-15']) {
      expect(masked(`DB_PASSWORD=${date}`), date).toEqual([date]);
      expect(masked(`password: ${date}`), date).toEqual([date]);
    }
    const fakeArn = ['arn:aws:x:', 'Fake', 'Passw0rd99'].join('');
    expect(masked(`secret: ${fakeArn}`)).toEqual([fakeArn]);
    // Only an ARN with all its parts: a real partition, a service, a real
    // region or none, a 12-digit account (none only for S3), a resource.
    for (const parts of [
      ['arn:aws:x:y::', 'Hunter2', 'Secret'],
      ['arn:aws-x:ab::123456789012:', 'Xy9Kq2', 'Lm12'],
      ['arn:aws:secretsmanager:us-east-1:12345:', 'Hunter2', 'Secret'],
    ]) {
      const value = parts.join('');
      expect(masked(`password: ${value}`), value).toEqual([value]);
    }
    for (const value of [
      'arn:aws:iam::123456789012:role/x',
      'arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:db-Ab12',
    ]) {
      expect(masked(`secret: ${value}`), value).toEqual([]);
    }
    // After a password key a resource name may be the password itself.
    const pw = ['Hunter', '22'].join('');
    for (const value of [
      `projects/p/secrets/${pw}`,
      `projects/p/secrets/x/versions/${pw}`,
      `arn:aws:iam::123456789012:role/${pw}`,
    ]) {
      for (const key of ['password', 'passwd', 'db_pass', 'pwd', 'passphrase']) {
        const text = `"${key}": "${value}"`;
        expect(masked(text), text).toEqual([value]);
      }
      for (const key of ['secret', 'api_token', 'access_key']) {
        const text = `"${key}": "${value}"`;
        expect(masked(text), text).toEqual([]);
      }
    }
  });

  it('leave keys that are not a credential, and values on the next line, readable', () => {
    for (const text of [
      `pass: ${password}`,
      `PASS=${password}`,
      'PWD=/home/alice/project',
      'OLDPWD=/home/alice',
      `bypass: ${password}`,
      `password_hash: ${password}`,
      `token_type: ${token}`,
      `primary_key: ${token}`,
      `password:\n  vault_path: ${password}`,
      `mysql -password ${password}`,
      `the password ${password}`,
    ]) {
      expect(masked(text), text).toEqual([]);
    }
  });
});

// Low-entropy fakes of a key's sizes: base64 of 16, 24, 32 and 64 bytes.
const key16 = `${'Ab1'.repeat(7)}A==`;
const key24 = `${'Ab1'.repeat(10)}Ab`;
const key32 = `${'Ab1'.repeat(14)}A=`;
const key64 = `${'Ab1'.repeat(28)}Ab==`;
/** URL-safe base64 of 32 bytes, padded, as a Fernet key is written. */
const fernet = `${'Ab_1'.repeat(10)}Ab1=`;

const symmetric = DEFAULT_RECOGNIZERS.filter((r) => r.id === 'core:symmetric-key-field');

describe('core:symmetric-key-field', () => {
  /** The texts `core:symmetric-key-field` masks in `text`. */
  function keys(text: string): string[] {
    return runRecognizers(text, symmetric, []).map((s) => s.text);
  }

  it('masks base64 of a key size after a key whose last word is key, the value only', () => {
    const cases: [string, string][] = [
      [`openssl-tool --key=${key32}`, key32],
      [`age-tool --key ${key16} -o out`, key16],
      [`APP_KEY=base64:${key32}`, key32],
      [`encryption_key: "${key32}"`, key32],
      [`const cipherKey = '${key16}';`, key16],
      [`hmac_key=${key64}`, key64],
      [`KEY=${key24}`, key24],
      [`"data.key": "${key32}"`, key32],
      [`APP_KEY="base64:${key32}"`, key32],
      [`"primaryKey": "${key32}"`, key32],
      [`PresharedKey = ${key32}`, key32],
      [`AESKey = "${key32}"`, key32],
      [`fernet_key = ${fernet}`, fernet],
      [`API key: ${key32}`, key32],
    ];
    for (const [text, key] of cases) {
      expect(keys(text), text).toEqual([key]);
    }
  });

  it('leaves public, database, cache and host keys, other words and other sizes readable', () => {
    for (const text of [
      `public_key: ${key32}`,
      `PublicKey = ${key32}`,
      `cache_key: ${key32}`,
      `ssh_host_key=${key32}`,
      `monkey = ${key32}`,
      `turkey: ${key32}`,
      'key: d41d8cd98f00b204e9800998ecf8427e',
      `key: ${'Ab1'.repeat(10)}`,
      `key: ${'ab1'.repeat(14)}a=`,
      `key = ${key32.slice(0, -1)}==`,
      `key:\n  ${key32}`,
      `the key ${key32}`,
      `-key ${key32}`,
      `  public key: ${key32}`,
      `Public Key: ${key32}`,
      `foreign_key: ${key32}`,
      `sort_key: ${key32}`,
      `partition-key: ${key32}`,
      `idempotency_key: ${key32}`,
      `gpg_key: ${key32}`,
      `pgp.key: ${key32}`,
      `Sec-WebSocket-Key: ${key16}`,
      `next_page_key: ${key32}`,
      `"nextPageKey": "${key32}"`,
      `label_api_key: ${key32}`,
      'curl --key /etc/Certs2024/serverKeys/client.key https://example.com',
      'debug1: Offering public key: /opt/Build2024/.ssh/id_ed25519',
      'Key: "uploads/2024/Invoices/Q3/Report1"',
      `fernet_key = ${fernet.slice(0, -1)}A`,
      `key = ${'Ab_1'.repeat(10)}A+1=`,
    ]) {
      expect(keys(text), text).toEqual([]);
    }
  });

  it('leaves a credential core:token-field takes to it', () => {
    for (const text of [`api_key: ${key32}`, `secret_key=${key32}`, `private_key: ${key32}`]) {
      expect(keys(text), text).toEqual([]);
      expect(masked(text), text).toEqual([key32]);
    }
  });
});
