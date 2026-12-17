import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface StoredDeviceCredentials {
  deviceId: string;
  deviceName: string;
  deviceSecret: string;
  wsUrl: string;
  backendUrl: string;
  enrolledAt: string;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

export function resolveDefaultDataDir(): string {
  return process.env.REMOTESHELL_DATA_DIR || path.join(os.homedir(), '.remoteshell');
}

export class CredentialStore {
  private readonly dataDir: string;
  private readonly keyPath: string;
  private readonly credPath: string;

  constructor(dataDir: string = resolveDefaultDataDir()) {
    this.dataDir = dataDir;
    this.keyPath = path.join(dataDir, '.device.key');
    this.credPath = path.join(dataDir, 'credentials.enc');
  }

  get dir(): string {
    return this.dataDir;
  }

  async ensureDataDir(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dataDir, 0o700).catch(() => {});
  }

  private async getOrCreateMachineKey(): Promise<Buffer> {
    await this.ensureDataDir();
    let rawKey: Buffer;
    try {
      const hex = (await fs.readFile(this.keyPath, 'utf8')).trim();
      rawKey = Buffer.from(hex, 'hex');
      if (rawKey.length !== 32) {
        throw new Error('Corrupt key length');
      }
    } catch {
      rawKey = crypto.randomBytes(32);
      await fs.writeFile(this.keyPath, rawKey.toString('hex'), { mode: 0o600 });
      await fs.chmod(this.keyPath, 0o600).catch(() => {});
    }

    const userContext = `${os.userInfo().uid}:${os.userInfo().username}:${os.hostname()}`;
    return Buffer.from(
      crypto.hkdfSync('sha256', rawKey, Buffer.from(userContext, 'utf8'), 'remoteshell-cred-v1', 32),
    );
  }

  async save(credentials: StoredDeviceCredentials): Promise<void> {
    const key = await this.getOrCreateMachineKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(credentials), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };

    const tmpPath = `${this.credPath}.tmp.${process.pid}`;
    await fs.writeFile(tmpPath, JSON.stringify(envelope), { mode: 0o600 });
    await fs.chmod(tmpPath, 0o600).catch(() => {});
    await fs.rename(tmpPath, this.credPath);
  }

  async load(): Promise<StoredDeviceCredentials | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.credPath, 'utf8');
    } catch {
      return null;
    }

    const envelope = JSON.parse(raw) as EncryptedEnvelope;
    if (envelope.v !== 1) {
      throw new Error('Unsupported credential envelope version');
    }

    const key = await this.getOrCreateMachineKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]);

    return JSON.parse(decrypted.toString('utf8')) as StoredDeviceCredentials;
  }

  async clear(): Promise<void> {
    await fs.rm(this.credPath, { force: true });
    await fs.rm(this.keyPath, { force: true });
  }
}
