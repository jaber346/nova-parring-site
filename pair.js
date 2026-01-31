import express from 'express';
import fs from 'fs-extra';
import path from 'path';
import pino from 'pino';
import pn from 'awesome-phonenumber';
import {
  makeWASocket,
  useMultiFileAuthState,
  delay,
  makeCacheableSignalKeyStore,
  Browsers,
  jidNormalizedUser,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { upload as megaUpload } from './mega.js';

const router = express.Router();

const MESSAGE = `
╭───────❖ NOVA-XMD ❖────────⬣
│ ✅ SESSION_ID générée avec succès !
│
│ 🚀 Déployez votre bot gratuitement sur Katabump :
│ 🔗 https://dashboard.katabump.com/auth/login#efded4
│
│ 💬 Channel WhatsApp:
│ ⛓️‍💥 https://whatsapp.com/channel/0029VbBrAUYAojYjf3Ndw70d
╰──────────────────────────⬣
`;

async function removeDir(dirPath) {
  try {
    if (await fs.pathExists(dirPath)) await fs.remove(dirPath);
  } catch {}
}

function randomMegaId(len = 6, numLen = 4) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  const number = Math.floor(Math.random() * Math.pow(10, numLen));
  return `${out}${number}`;
}

/**
 * Accepts different MEGA link formats:
 *  - https://mega.nz/file/<id>#<key>
 *  - https://mega.nz/#!<id>!<key>
 */
function parseMegaLink(url) {
  if (!url) return null;

  // new format
  let m = String(url).match(/mega\.nz\/file\/([^#/?]+)#([^\s]+)/i);
  if (m) return { id: m[1], key: m[2] };

  // old format
  m = String(url).match(/mega\.nz\/#!([^!/?]+)!([^\s]+)/i);
  if (m) return { id: m[1], key: m[2] };

  return null;
}

router.get('/', async (req, res) => {
  let num = req.query.number;

  if (!num) {
    return res.status(400).send({
      error: 'Missing number query param. Example: /code?number=226XXXXXXXX'
    });
  }

  // Always use an absolute path so Render/Katabump CWD doesn't break it
  const authDir = path.join(process.cwd(), 'auth_info_baileys');
  await removeDir(authDir);

  // Normalize number: keep only digits
  num = String(num).replace(/[^0-9]/g, '');
  const phone = pn('+' + num);

  if (!phone.isValid()) {
    return res.status(400).send({
      error: 'Invalid phone number. Use full international format, e.g. 226XXXXXXXX'
    });
  }

  // e164 digits without +
  num = phone.getNumber('e164').replace('+', '');

  let tries = 0;
  let pairingCodeSent = false;

  const runSession = async () => {
    tries += 1;

    try {
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }))
        },
        printQRInTerminal: false,
        logger: pino({ level: 'fatal' }),
        browser: Browsers.windows('Chrome'),
        markOnlineOnConnect: false
      });

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        if (connection === 'open') {
          // Wait a bit for creds to be saved
          await delay(800);

          const credsFile = path.join(authDir, 'creds.json');
          if (!(await fs.pathExists(credsFile))) return;

          try {
            const id = randomMegaId();
            const megaLink = await megaUpload(fs.createReadStream(credsFile), `${id}.json`);

            const parsed = parseMegaLink(megaLink);
            if (!parsed) throw new Error('MEGA link format not recognized');

            // Session format used by your bot downloader
            const sessionId = `nova~${parsed.id}#${parsed.key}`;

            const userJid = jidNormalizedUser(num + '@s.whatsapp.net');
            const m1 = await sock.sendMessage(userJid, { text: sessionId });
            await sock.sendMessage(userJid, { text: MESSAGE, quoted: m1 });
          } catch (err) {
            // If MEGA creds are missing/wrong, tell the user in a friendly way
            try {
              const userJid = jidNormalizedUser(num + '@s.whatsapp.net');
              await sock.sendMessage(userJid, {
                text:
                  '❌ Impossible d’uploader la session sur MEGA.\n' +
                  '➡️ Vérifie MEGA_EMAIL et MEGA_PASSWORD dans Render (Environment Variables).\n' +
                  'Détails: ' +
                  String(err?.message || err)
              });
            } catch {}
          } finally {
            await delay(500);
            await removeDir(authDir);
            try { sock.end?.(); } catch {}
          }
        }

        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;

          // 401 = logged out (session invalid)
          if (code === 401) {
            await removeDir(authDir);
            try { sock.end?.(); } catch {}
            return;
          }

          // Avoid infinite loops: retry only once if we haven't sent the pairing code yet
          if (!pairingCodeSent && tries < 2) {
            await delay(1200);
            await runSession();
          } else {
            await removeDir(authDir);
            try { sock.end?.(); } catch {}
          }
        }
      });

      // Pairing code
      if (!sock.authState.creds.registered) {
        await delay(1200);
        try {
          let code = await sock.requestPairingCode(num);
          code = code?.match(/.{1,4}/g)?.join('-') || code;

          pairingCodeSent = true;
          if (!res.headersSent) res.send({ code });
        } catch (err) {
          if (!res.headersSent) {
            res.status(503).send({
              error:
                'Failed to get pairing code. If this keeps happening, WhatsApp may be blocking the server IP.',
              details: String(err?.message || err)
            });
          }
          await removeDir(authDir);
          try { sock.end?.(); } catch {}
        }
      }
    } catch (err) {
      console.error('Fatal error:', err);
      await removeDir(authDir);
      if (!res.headersSent) {
        res.status(503).send({
          error: 'Service Unavailable',
          details: String(err?.message || err)
        });
      }
    }
  };

  await runSession();
});

// Don't crash the server on noisy errors
process.on('uncaughtException', (err) => {
  const e = String(err);
  const ignore = [
    'conflict',
    'not-authorized',
    'Socket connection timeout',
    'rate-overlimit',
    'Connection Closed',
    'Timed Out',
    'Value not found',
    'Stream Errored',
    'statusCode: 515',
    'statusCode: 503'
  ];
  if (!ignore.some((x) => e.includes(x))) {
    console.log('Caught exception:', err);
  }
});

export default router;
