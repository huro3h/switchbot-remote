import pkg from '../package.json';

const SWITCHBOT_API_BASE = 'https://api.switch-bot.com';

interface DeviceEntry {
  deviceId: string;
  label: string;
}

export interface Env {
  SWITCHBOT_TOKEN: string;
  SWITCHBOT_SECRET: string;
  AC_DEVICE_ID: string;
  PLUG_DEVICES: string;
  IR_LIGHTS: string;
  SENSOR_DEVICES?: string;
  ASSETS: Fetcher;
}

function getPlugDevices(env: Env): Record<string, DeviceEntry> {
  return JSON.parse(env.PLUG_DEVICES);
}

function getIrLights(env: Env): Record<string, DeviceEntry> {
  return JSON.parse(env.IR_LIGHTS);
}

function getSensorDevices(env: Env): Record<string, DeviceEntry> {
  if (!env.SENSOR_DEVICES) return {};
  try {
    return JSON.parse(env.SENSOR_DEVICES);
  } catch {
    return {};
  }
}

const IR_LIGHT_COMMANDS = new Set(['turnOn', 'turnOff', 'brightnessUp', 'brightnessDown']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

async function buildSwitchBotHeaders(token: string, secret: string): Promise<Record<string, string>> {
  const t = Date.now().toString();
  const nonce = crypto.randomUUID();
  const stringToSign = `${token}${t}${nonce}`;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(stringToSign));
  const sign = btoa(String.fromCharCode(...new Uint8Array(signature))).toUpperCase();

  return {
    Authorization: token,
    sign,
    t,
    nonce,
    'Content-Type': 'application/json',
  };
}

class VersionInjector {
  element(element: Element) {
    element.setInnerContent(`v${pkg.version}`);
  }
}

async function serveAsset(request: Request, env: Env): Promise<Response> {
  const res = await env.ASSETS.fetch(request);
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) return res;
  return new HTMLRewriter().on('#appVersion', new VersionInjector()).transform(res);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const { pathname } = new URL(request.url);

    if (pathname === '/command' && request.method === 'POST') {
      const { temperature, mode, fanSpeed, power } = await request.json<{
        temperature: number;
        mode: number;
        fanSpeed: number;
        power: 'on' | 'off';
      }>();

      const res = await fetch(`${SWITCHBOT_API_BASE}/v1.1/devices/${env.AC_DEVICE_ID}/commands`, {
        method: 'POST',
        headers: await buildSwitchBotHeaders(env.SWITCHBOT_TOKEN, env.SWITCHBOT_SECRET),
        body: JSON.stringify({
          command: 'setAll',
          parameter: `${temperature},${mode},${fanSpeed},${power}`,
          commandType: 'command',
        }),
      });
      return jsonResponse(await res.json());
    }

    if (pathname === '/plugs' && request.method === 'GET') {
      const plugs = await Promise.all(
        Object.entries(getPlugDevices(env)).map(async ([id, d]) => {
          const res = await fetch(`${SWITCHBOT_API_BASE}/v1.1/devices/${d.deviceId}/status`, {
            headers: await buildSwitchBotHeaders(env.SWITCHBOT_TOKEN, env.SWITCHBOT_SECRET),
          });
          const data = await res.json<{ statusCode: number; body?: { power?: 'on' | 'off' } }>();
          const power = data.statusCode === 100 ? data.body?.power ?? null : null;
          return { id, label: d.label, power };
        })
      );
      return jsonResponse(plugs);
    }

    if (pathname === '/plug-command' && request.method === 'POST') {
      const { id, power } = await request.json<{ id: string; power: 'on' | 'off' }>();

      const device = getPlugDevices(env)[id];
      if (!device) {
        return jsonResponse({ message: `unknown plug id: ${id}` }, 404);
      }

      const res = await fetch(`${SWITCHBOT_API_BASE}/v1.1/devices/${device.deviceId}/commands`, {
        method: 'POST',
        headers: await buildSwitchBotHeaders(env.SWITCHBOT_TOKEN, env.SWITCHBOT_SECRET),
        body: JSON.stringify({
          command: power === 'on' ? 'turnOn' : 'turnOff',
          parameter: 'default',
          commandType: 'command',
        }),
      });
      return jsonResponse(await res.json());
    }

    if (pathname === '/sensors' && request.method === 'GET') {
      const sensors = await Promise.all(
        Object.entries(getSensorDevices(env)).map(async ([id, d]) => {
          const empty = { id, label: d.label, temperature: null, humidity: null, co2: null, battery: null };
          try {
            const res = await fetch(`${SWITCHBOT_API_BASE}/v1.1/devices/${d.deviceId}/status`, {
              headers: await buildSwitchBotHeaders(env.SWITCHBOT_TOKEN, env.SWITCHBOT_SECRET),
            });
            const data = await res.json<{
              statusCode: number;
              body?: { temperature?: number; humidity?: number; CO2?: number; battery?: number };
            }>();
            if (data.statusCode !== 100) return empty;
            const b = data.body ?? {};
            return {
              id,
              label: d.label,
              temperature: b.temperature ?? null,
              humidity: b.humidity ?? null,
              co2: b.CO2 ?? null,
              battery: b.battery ?? null,
            };
          } catch {
            return empty;
          }
        })
      );
      return jsonResponse(sensors);
    }

    if (pathname === '/ir-lights' && request.method === 'GET') {
      const lights = Object.entries(getIrLights(env)).map(([id, d]) => ({ id, label: d.label }));
      return jsonResponse(lights);
    }

    if (pathname === '/ir-light-command' && request.method === 'POST') {
      const { id, command } = await request.json<{ id: string; command: string }>();

      if (!IR_LIGHT_COMMANDS.has(command)) {
        return jsonResponse({ message: `unsupported command: ${command}` }, 400);
      }

      const device = getIrLights(env)[id];
      if (!device) {
        return jsonResponse({ message: `unknown light id: ${id}` }, 404);
      }

      const res = await fetch(`${SWITCHBOT_API_BASE}/v1.1/devices/${device.deviceId}/commands`, {
        method: 'POST',
        headers: await buildSwitchBotHeaders(env.SWITCHBOT_TOKEN, env.SWITCHBOT_SECRET),
        body: JSON.stringify({
          command,
          parameter: 'default',
          commandType: 'command',
        }),
      });
      return jsonResponse(await res.json());
    }

    return serveAsset(request, env);
  },
};
