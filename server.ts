import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { ZipArchive } from 'archiver';
import crypto from 'crypto';
import nacl from 'tweetnacl';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const rootDir = process.cwd();

const app = express();
const PORT = 3000;

// Persistent Server JSON Database file
const DB_DIR = path.join(rootDir, 'data');
const DB_FILE = path.join(DB_DIR, 'server_db.json');

interface ServerDatabase {
  pedidos: any[];
  empresaConfig: any | null;
  tiendaConfig: any | null;
  sucursales?: any[] | null;
  productos: any[] | null;
  inventario: any[] | null;
  factoryResetAt?: string | null;
}

function parseIsoMsServer(val: unknown): number {
  if (typeof val !== 'string' || !val.trim()) return 0;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function sanitizeEmpresaAfterReset(empresa: any, dbResetAt?: string | null): { cleaned: any; modified: boolean } {
  if (!empresa || typeof empresa !== 'object') {
    return { cleaned: empresa, modified: false };
  }
  const resetMs = Math.max(parseIsoMsServer(dbResetAt), parseIsoMsServer(empresa.factoryResetAt));
  if (resetMs <= 0) {
    return { cleaned: empresa, modified: false };
  }
  const fiscalMs = parseIsoMsServer(empresa.fiscalUpdatedAt);
  if (fiscalMs > resetMs) {
    return { cleaned: empresa, modified: false };
  }
  const hasStaleFiscal =
    Boolean(empresa.nombreEmpresa) ||
    Boolean(empresa.rif) ||
    Boolean(empresa.direccionFiscal) ||
    Boolean(empresa.telefono) ||
    Boolean(empresa.logoUrl) ||
    Boolean(empresa.piePaginaTicket);

  if (!hasStaleFiscal) {
    return { cleaned: empresa, modified: false };
  }

  return {
    cleaned: {
      ...empresa,
      nombreEmpresa: '',
      rif: '',
      direccionFiscal: '',
      telefono: '',
      logoUrl: '',
      piePaginaTicket: '',
      fiscalUpdatedAt: '',
      factoryResetAt: empresa.factoryResetAt || dbResetAt || new Date(resetMs).toISOString(),
    },
    modified: true,
  };
}

function readServerDb(): ServerDatabase {
  try {
    if (!fs.existsSync(DB_DIR)) {
      fs.mkdirSync(DB_DIR, { recursive: true });
    }
    if (fs.existsSync(DB_FILE)) {
      const data = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed: ServerDatabase = JSON.parse(data);
      const { cleaned, modified } = sanitizeEmpresaAfterReset(parsed.empresaConfig, parsed.factoryResetAt);
      if (modified) {
        parsed.empresaConfig = cleaned;
        if (!parsed.factoryResetAt && cleaned?.factoryResetAt) {
          parsed.factoryResetAt = cleaned.factoryResetAt;
        }
        saveServerDb(parsed);
      }
      return parsed;
    }
  } catch (err) {
    console.error('Error reading server DB:', err);
  }
  return {
    pedidos: [],
    empresaConfig: null,
    tiendaConfig: null,
    sucursales: null,
    productos: null,
    inventario: null,
    factoryResetAt: null,
  };
}

function saveServerDb(db: ServerDatabase) {
  try {
    if (!fs.existsSync(DB_DIR)) {
      fs.mkdirSync(DB_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error saving server DB:', err);
  }
}

// Middleware for parsing JSON with generous limit for images and PDFs
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Enable CORS and preflight handling for all /api routes
const ALLOWED_ORIGINS = process.env.CORS_ALLOWED_ORIGINS?.split(',').map(o => o.trim().toLowerCase()) || [
  'http://localhost:5173',    // Vite dev server
  'http://localhost:3000',    // Production server
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
];
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  const originLower = origin ? origin.toLowerCase() : '';
  const isAllowedOrigin = origin ? ALLOWED_ORIGINS.includes(originLower) : false;
  res.header('Access-Control-Allow-Origin', isAllowedOrigin ? origin : ALLOWED_ORIGINS[0]);
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token, x-requested-with');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// In-Memory Sliding Window Rate Limiter
interface RateLimitConfig {
  windowMs: number;
  max: number;
  message: string;
}

function createRateLimiter(config: RateLimitConfig) {
  const requests = new Map<string, { count: number; resetTime: number }>();

  // Cleanup expired entries periodically
  setInterval(() => {
    const now = Date.now();
    for (const [key, record] of requests.entries()) {
      if (now > record.resetTime) {
        requests.delete(key);
      }
    }
  }, 5 * 60 * 1000);

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const clientIp = String(rawIp).split(',')[0].trim();
    const now = Date.now();
    const record = requests.get(clientIp);

    if (!record || now > record.resetTime) {
      requests.set(clientIp, { count: 1, resetTime: now + config.windowMs });
      return next();
    }

    record.count++;
    if (record.count > config.max) {
      const retryAfterSec = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      return res.status(429).json({
        success: false,
        error: config.message,
        retryAfterSeconds: retryAfterSec,
      });
    }

    next();
  };
}

const apiGeneralLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: 'Demasiadas solicitudes al servidor. Por favor espere un momento.',
});

const invoiceRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: 'Límite de análisis de facturas alcanzado (máx 15 por minuto). Espere 60 segundos.',
});

const orderRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 30,
  message: 'Límite de pedidos alcanzado. Por favor espere unos minutos antes de emitir un nuevo pedido.',
});

const licenseRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: 'Demasiadas solicitudes de emisión de licencia. Espere un momento.',
});

// Apply general limiter on all /api routes
app.use('/api', apiGeneralLimiter);

// API Root endpoint: auto-redirects web browsers to POS app (/), returns status for API clients
app.get(['/api', '/api/'], (req, res) => {
  const isBrowser = req.accepts('html') && !req.xhr && !req.headers['x-requested-with'];
  if (isBrowser) {
    return res.redirect('/');
  }
  return res.json({
    success: true,
    name: 'OmniPOS Multi-Sucursal API',
    status: 'online',
    version: '2.0.0',
    time: new Date().toISOString(),
  });
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// API: Consulta automática de Tasa Oficial BCV en tiempo real con caché
let cachedBcvRate: { tasa: number; fecha: string; lastFetched: number } | null = null;

app.get('/api/bcv-rate', async (req, res) => {
  try {
    const now = Date.now();
    // Cache de 10 minutos para proteger cuota y responder a alta velocidad
    if (cachedBcvRate && now - cachedBcvRate.lastFetched < 10 * 60 * 1000) {
      return res.json({
        success: true,
        tasa: cachedBcvRate.tasa,
        fecha: cachedBcvRate.fecha,
        fuente: 'Banco Central de Venezuela (BCV Oficial - Caché)',
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);

    const response = await fetch('https://ve.dolarapi.com/v1/dolares/oficial', {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`Respuesta HTTP ${response.status} de la API oficial`);
    }

    const data: any = await response.json();
    const tasa = typeof data.promedio === 'number' ? data.promedio : parseFloat(data.promedio);

    if (tasa && !isNaN(tasa) && tasa > 0) {
      cachedBcvRate = {
        tasa: +tasa.toFixed(2),
        fecha: data.fechaActualizacion || new Date().toISOString(),
        lastFetched: now,
      };

      return res.json({
        success: true,
        tasa: cachedBcvRate.tasa,
        fecha: cachedBcvRate.fecha,
        fuente: 'Banco Central de Venezuela (BCV Oficial en Vivo)',
      });
    }

    throw new Error('Formato de tasa inválido devuelto por el servicio.');
  } catch (err: any) {
    console.warn('Aviso: Consulta de tasa BCV en vivo:', err.message);
    if (cachedBcvRate) {
      return res.json({
        success: true,
        tasa: cachedBcvRate.tasa,
        fecha: cachedBcvRate.fecha,
        fuente: 'Banco Central de Venezuela (Última Tasa Registrada)',
      });
    }
    return res.status(503).json({
      success: false,
      error: 'No se pudo obtener la tasa BCV automáticamente: ' + err.message,
    });
  }
});

// API: Obtener todos los pedidos web / online
app.get('/api/pedidos', (req, res) => {
  try {
    const db = readServerDb();
    res.json({ success: true, pedidos: db.pedidos || [] });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API: Guardar nuevo pedido (creado desde el celular, tablet o laptop) con rate limit y validación estricta
app.post('/api/pedidos', orderRateLimiter, (req, res) => {
  try {
    const pedido = req.body;
    if (!pedido || typeof pedido !== 'object') {
      return res.status(400).json({ success: false, error: 'El cuerpo de la solicitud no contiene un objeto válido.' });
    }

    const clienteNombre = String(pedido.clienteNombre || '').trim();
    if (!clienteNombre || clienteNombre.length < 2 || clienteNombre.length > 150) {
      return res.status(400).json({ success: false, error: 'El nombre del cliente es obligatorio (2-150 caracteres).' });
    }

    const detallesList = Array.isArray(pedido.detalles) && pedido.detalles.length > 0
      ? pedido.detalles
      : Array.isArray(pedido.items)
        ? pedido.items
        : null;

    if (!detallesList || detallesList.length === 0) {
      return res.status(400).json({ success: false, error: 'El pedido debe contener al menos un renglón o producto.' });
    }

    if (detallesList.length > 200) {
      return res.status(400).json({ success: false, error: 'El pedido excede el máximo de 200 renglones permitidos.' });
    }

    const totalUsd = Number(pedido.total ?? pedido.totalUsd);
    if (isNaN(totalUsd) || totalUsd < 0) {
      return res.status(400).json({ success: false, error: 'El total del pedido (USD) debe ser un monto numérico positivo.' });
    }

    const validStates = ['pendiente', 'confirmado', 'preparando', 'despachado', 'en_camino', 'entregado', 'cancelado', 'facturado'];

    // Sanitizar datos del pedido preservando el esquema PedidoOnline
    const cleanPedido = {
      ...pedido,
      id: String(pedido.id || ('ped_' + Date.now())).replace(/[^a-zA-Z0-9_\-]/g, ''),
      numeroPedido: String(pedido.numeroPedido || ('PED-' + Date.now())).slice(0, 30),
      clienteNombre: clienteNombre.slice(0, 150),
      clienteTelefono: String(pedido.clienteTelefono || '').slice(0, 35),
      direccionEntrega: pedido.direccionEntrega ? String(pedido.direccionEntrega).slice(0, 300) : undefined,
      detalles: detallesList,
      estado: validStates.includes(pedido.estado) ? pedido.estado : 'pendiente',
      total: +totalUsd.toFixed(2),
      totalUsd: +totalUsd.toFixed(2),
      fecha: pedido.fecha || new Date().toISOString(),
    };

    const db = readServerDb();
    if (!Array.isArray(db.pedidos)) {
      db.pedidos = [];
    }
    const existingIndex = db.pedidos.findIndex((p: any) => p.id === cleanPedido.id);
    if (existingIndex >= 0) {
      db.pedidos[existingIndex] = cleanPedido;
    } else {
      db.pedidos.unshift(cleanPedido);
    }
    saveServerDb(db);
    console.log(`[PEDIDO RECIBIDO] ${cleanPedido.numeroPedido} por ${cleanPedido.clienteNombre} ($${cleanPedido.total})`);
    return res.json({ success: true, pedido: cleanPedido });
  } catch (err: any) {
    console.error('Error al guardar pedido online:', err);
    return res.status(500).json({ success: false, error: 'Error interno al procesar el pedido.' });
  }
});

// API: Actualizar estado de pedido con validación de estados permitidos
const VALID_PEDIDO_STATES = ['pendiente', 'confirmado', 'preparando', 'despachado', 'en_camino', 'entregado', 'cancelado', 'facturado'];

app.patch('/api/pedidos/:id', (req, res) => {
  try {
    const { id } = req.params;
    if (!id || typeof id !== 'string' || id.length > 80) {
      return res.status(400).json({ success: false, error: 'Identificador de pedido inválido.' });
    }

    const { estado, detallePago, correlativoFactura } = req.body;
    if (estado && !VALID_PEDIDO_STATES.includes(estado)) {
      return res.status(400).json({
        success: false,
        error: `Estado inválido. Valores permitidos: ${VALID_PEDIDO_STATES.join(', ')}`,
      });
    }

    const db = readServerDb();
    if (!Array.isArray(db.pedidos)) db.pedidos = [];
    const index = db.pedidos.findIndex((p: any) => p.id === id);
    if (index >= 0) {
      if (estado) db.pedidos[index].estado = estado;
      if (detallePago) db.pedidos[index].detallePago = String(detallePago).slice(0, 200);
      if (correlativoFactura) db.pedidos[index].correlativoFactura = String(correlativoFactura).slice(0, 50);
      saveServerDb(db);
      return res.json({ success: true, pedido: db.pedidos[index] });
    }
    return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
  } catch (err: any) {
    console.error('Error al actualizar estado del pedido:', err);
    return res.status(500).json({ success: false, error: 'Error interno al actualizar pedido.' });
  }
});

// API: Sincronización de estado general entre dispositivos (productos, tasa, config, sucursales)
app.get('/api/sync/state', (req, res) => {
  try {
    const db = readServerDb();
    res.json({
      success: true,
      pedidos: db.pedidos || [],
      empresaConfig: db.empresaConfig || null,
      tiendaConfig: db.tiendaConfig || null,
      sucursales: db.sucursales || null,
      productos: db.productos || null,
      inventario: db.inventario || null,
      factoryResetAt: db.factoryResetAt || null,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'Error interno al obtener sincronización.' });
  }
});

app.post('/api/sync/state', (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ success: false, error: 'Cuerpo de sincronización inválido.' });
    }

    const { empresaConfig, tiendaConfig, sucursales, productos, inventario, pedidos, replacePedidos, clientFactoryResetAt } = req.body;
    const db = readServerDb();

    const serverResetMs = parseIsoMsServer(db.factoryResetAt || db.empresaConfig?.factoryResetAt);
    const clientResetMs = parseIsoMsServer(clientFactoryResetAt || empresaConfig?.factoryResetAt);

    // Reject stale pre-reset tabs trying to overwrite a factory-reset server state
    if (serverResetMs > 0 && clientResetMs < serverResetMs) {
      return res.json({
        success: false,
        resetRequired: true,
        factoryResetAt: db.factoryResetAt || db.empresaConfig?.factoryResetAt,
        empresaConfig: db.empresaConfig || null,
        tiendaConfig: db.tiendaConfig || null,
        sucursales: db.sucursales || null,
      });
    }

    if (empresaConfig && typeof empresaConfig === 'object') {
      const { cleaned } = sanitizeEmpresaAfterReset(empresaConfig, db.factoryResetAt);
      db.empresaConfig = cleaned;
    }
    if (tiendaConfig && typeof tiendaConfig === 'object') {
      db.tiendaConfig = tiendaConfig;
    }
    if (Array.isArray(sucursales) && sucursales.length > 0) {
      db.sucursales = sucursales;
    }
    if (Array.isArray(productos)) {
      db.productos = productos;
    }
    if (Array.isArray(inventario)) {
      db.inventario = inventario;
    }
    if (Array.isArray(pedidos)) {
      if (replacePedidos) {
        db.pedidos = pedidos;
      } else {
        const map = new Map();
        (db.pedidos || []).forEach((p: any) => map.set(p.id, p));
        pedidos.forEach((p: any) => {
          if (p && p.id) map.set(p.id, p);
        });
        db.pedidos = Array.from(map.values()).sort(
          (a, b) => new Date(b.fecha || 0).getTime() - new Date(a.fecha || 0).getTime()
        );
      }
    }
    saveServerDb(db);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error al sincronizar estado:', err);
    res.status(500).json({ success: false, error: 'Error interno en sincronización.' });
  }
});

// API: Reinicio de fábrica en servidor (limpia pedidos web, catálogo e información fiscal)
app.post('/api/system/factory-reset', (req, res) => {
  try {
    const adminToken = String(req.headers['x-admin-token'] || req.body?.adminToken || '').trim();
    const validSecret = (process.env.ADMIN_DEV_KEY || '').trim();
    if (!validSecret || !adminToken || adminToken !== validSecret) {
      return res.status(403).json({ success: false, error: 'Se requiere clave maestra de desarrollador para reiniciar el servidor.' });
    }

    const { empresaConfig, tiendaConfig, sucursales, factoryResetAt } = req.body || {};
    const resetStamp = typeof factoryResetAt === 'string' && factoryResetAt ? factoryResetAt : new Date().toISOString();
    const sanitizedEmpresa =
      empresaConfig && typeof empresaConfig === 'object'
        ? sanitizeEmpresaAfterReset({ ...empresaConfig, factoryResetAt: resetStamp, fiscalUpdatedAt: '' }, resetStamp).cleaned
        : null;

    const cleanDb: ServerDatabase = {
      pedidos: [],
      empresaConfig: sanitizedEmpresa,
      tiendaConfig: tiendaConfig && typeof tiendaConfig === 'object' ? tiendaConfig : null,
      sucursales: Array.isArray(sucursales) && sucursales.length > 0 ? sucursales : null,
      productos: [],
      inventario: [],
      factoryResetAt: resetStamp,
    };
    saveServerDb(cleanDb);
    console.log(`[FACTORY RESET] Base de datos del servidor reiniciada en ${resetStamp}`);
    return res.json({ success: true, factoryResetAt: resetStamp });
  } catch (err: any) {
    console.error('Error en factory-reset del servidor:', err);
    return res.status(500).json({ success: false, error: 'Error interno al reiniciar servidor.' });
  }
});

// API: Verificación de Token Maestro de Desarrollador (para operaciones protegidas como agregar sucursales)
app.post('/api/developer/verify-token', licenseRateLimiter, (req, res) => {
  try {
    const rawToken =
      (req.body && typeof req.body.token === 'string' ? req.body.token : '') ||
      (typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : '');
    const token = rawToken.trim();
    const validSecret = (process.env.ADMIN_DEV_KEY || '').trim();

    if (!token) {
      return res.status(403).json({
        success: false,
        error: 'Acceso denegado: Debe ingresar el Token Maestro de Desarrollador.',
      });
    }

    const tokenDigest = crypto.createHash('sha256').update(token).digest();
    const secretDigest = crypto.createHash('sha256').update(validSecret).digest();

    if (!crypto.timingSafeEqual(tokenDigest, secretDigest)) {
      return res.status(403).json({
        success: false,
        error: 'Token Maestro de Desarrollador inválido. Solo el desarrollador autorizado puede crear nuevas sucursales.',
      });
    }

    return res.json({ success: true, authorized: true });
  } catch (err: any) {
    console.error('Error verifying developer token:', err);
    return res.status(500).json({ success: false, error: 'Error interno al verificar el token.' });
  }
});

// Download full repository as a .zip file (Protected - requires developer authorization token)
app.get('/api/download-zip', (req, res) => {
  try {
    const devToken = (req.query.token as string) || (req.headers['x-admin-token'] as string);
    const validSecret = (process.env.ADMIN_DEV_KEY || '').trim();

    // Verify developer credential using timing-safe comparison
    if (!devToken || !validSecret || !crypto.timingSafeEqual(Buffer.from(devToken.trim()), Buffer.from(validSecret))) {
      return res.status(403).json({
        success: false,
        error: 'Acceso denegado: Se requiere autorización de desarrollador para descargar el código fuente.',
      });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="sistema-pos-multisucursal.zip"'
    );

    const archive = new ZipArchive({
      zlib: { level: 9 },
    });

    archive.on('error', (err: any) => {
      console.error('Archiver error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Error generating zip: ' + err.message });
      }
    });

    archive.pipe(res);

    // Glob files, excluding sensitive data, customer records, secrets and environment configs
    archive.glob('**/*', {
      cwd: rootDir,
      ignore: [
        'node_modules/**',
        'dist/**',
        '.git/**',
        '.aistudio/**',
        'data/**',
        '.env*',
        'firebase-applet-config.json',
        '**/*.zip',
        '**/*.tar.gz',
      ],
      dot: true,
    });

    archive.finalize();
  } catch (err: any) {
    console.error('Error generating zip:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error generating zip: ' + err.message });
    }
  }
});

// Ed25519 Asymmetric Cryptographic Signing Keys (Private Key strictly kept on Server)
// IMPORTANT: This MUST be set via DEV_LICENSE_ED25519_SECRET_KEY environment variable
// The corresponding public key (for clients) is: 7ed10863ff7693b72c2c351ce688d2c55c0dda497a32e43b4603919921475431
const ED25519_SECRET_KEY_HEX = process.env.DEV_LICENSE_ED25519_SECRET_KEY?.trim() || '';
function validateEd25519SigningKey() {
  if (!ED25519_SECRET_KEY_HEX || ED25519_SECRET_KEY_HEX.length !== 128) {
    throw new Error('DEV_LICENSE_ED25519_SECRET_KEY environment variable must be set with a valid 64-byte hex string');
  }
}


function signLicensePayloadEd25519(base64Payload: string, machineId: string): string {
  const secretKeyBytes = Uint8Array.from(Buffer.from(ED25519_SECRET_KEY_HEX, 'hex'));
  const messageStr = `${base64Payload}::${machineId.trim().toUpperCase()}`;
  const messageBytes = Uint8Array.from(Buffer.from(messageStr, 'utf-8'));
  const signatureBytes = nacl.sign.detached(messageBytes, secretKeyBytes);
  return Buffer.from(signatureBytes).toString('hex');
}

// Protected Developer License Generator Endpoint (Requires Master Developer Secret)
app.post('/api/developer/license/generate', licenseRateLimiter, (req, res) => {
  try {
    const { machineId, empresa, rif, tipo, fechaEmision, fechaVencimiento, cajasMax, sucursalesMax, devSecret } = req.body;
    const token = devSecret || (req.headers['x-admin-token'] as string);
    const validSecret = (process.env.ADMIN_DEV_KEY || '').trim();

    if (!token || !validSecret || token !== validSecret) {
      return res.status(403).json({
        success: false,
        error: 'Acceso denegado: Se requiere la clave maestra de desarrollador para emitir licencias.',
      });
    }

    if (!machineId || !empresa) {
      return res.status(400).json({ success: false, error: 'machineId y empresa son campos requeridos.' });
    }

    const payload = {
      machineId: String(machineId).trim().toUpperCase(),
      empresa: String(empresa).trim(),
      rif: String(rif || 'J-00000000-0').trim().toUpperCase(),
      tipo: tipo || 'vitalicia',
      fechaEmision: fechaEmision || new Date().toISOString().split('T')[0],
      fechaVencimiento: fechaVencimiento || 'VITALICIA',
      cajasMax: Number(cajasMax) || 1,
      sucursalesMax: Number(sucursalesMax) || 1,
    };

    const jsonStr = JSON.stringify(payload);
    const base64Payload = Buffer.from(jsonStr, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    // 1. Modern Ed25519 Asymmetric Digital Signature (64-byte un-truncated signature)
    const ed25519SigHex = signLicensePayloadEd25519(base64Payload, payload.machineId);
    const activationKey = `ED2-${base64Payload}.${ed25519SigHex}`;

    // 2. Legacy signature for backwards compatibility / migration
    // Default legacy secret for development - should be unique per production deployment
    const legacySecret = process.env.LICENSE_MASTER_KEY?.trim() || 'POS_CRYPT_SEC_KEY_VAL_2026_MULTI_BRANCH_LATAM_G82X';

    const legacyHash = crypto.createHash('sha256')
      .update(`${base64Payload}::${legacySecret}::${payload.machineId}`)
      .digest('hex');
    const legacyKey = `LIC-${base64Payload}.${legacyHash.substring(0, 16).toUpperCase()}`;

    return res.json({
      success: true,
      key: activationKey,
      legacyKey,
      payload,
      algorithm: 'Ed25519 Asymmetric Digital Signature',
    });
  } catch (err: any) {
    console.error('Error generating developer license:', err);
    return res.status(500).json({ success: false, error: 'Error interno al generar licencia.' });
  }
});

// Official Trial / Demo License Endpoint (15 days evaluation)
app.post('/api/developer/license/trial', licenseRateLimiter, (req, res) => {
  try {
    const { machineId, empresa, rif } = req.body;
    if (!machineId) {
      return res.status(400).json({ success: false, error: 'machineId es requerido para el período de prueba.' });
    }

    const now = new Date();
    const expDate = new Date();
    expDate.setDate(expDate.getDate() + 15);

    const payload = {
      machineId: String(machineId).trim().toUpperCase(),
      empresa: String(empresa || 'Negocio Demo Evaluación').trim(),
      rif: String(rif || 'J-00000000-0').trim().toUpperCase(),
      tipo: 'demo' as const,
      fechaEmision: now.toISOString().split('T')[0],
      fechaVencimiento: expDate.toISOString().split('T')[0],
      cajasMax: 2,
      sucursalesMax: 2,
    };

    const jsonStr = JSON.stringify(payload);
    const base64Payload = Buffer.from(jsonStr, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const ed25519SigHex = signLicensePayloadEd25519(base64Payload, payload.machineId);
    const activationKey = `ED2-${base64Payload}.${ed25519SigHex}`;

    return res.json({
      success: true,
      key: activationKey,
      payload,
      message: 'Licencia Demo de 15 días emitida con firma digital oficial.',
    });
  } catch (err: any) {
    console.error('Error issuing trial license:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Lazy initialization of Gemini client
let aiClient: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('La variable de entorno GEMINI_API_KEY no está configurada en los Secrets del servidor.');
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// Allowed MIME types and max size for invoice documents
const ALLOWED_INVOICE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/jpg', 'application/pdf'];
const MAX_INVOICE_BASE64_LENGTH = 35 * 1024 * 1024; // ~25MB file size limit

interface InvoiceParseJob {
  id: string;
  status: 'processing' | 'completed' | 'error';
  createdAt: number;
  data?: any;
  error?: string;
  errorStatus?: number;
}

const invoiceParseJobs = new Map<string, InvoiceParseJob>();

// Cleanup finished/expired invoice parse jobs every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, job] of invoiceParseJobs.entries()) {
    if (job.createdAt < cutoff) {
      invoiceParseJobs.delete(id);
    }
  }
}, 5 * 60 * 1000);

const INVOICE_PROMPT_TEXT = `
Eres un asistente contable y administrativo de alta precisión especializado en facturas comerciales y notas de entrega de proveedores (incluyendo facturación venezolana con IVA 16%, exentos (E), gravados (G), RIF, número de control, y códigos de barra).

Analiza detalladamente este documento (imagen o archivo PDF de factura de proveedor) y extrae de forma estructurada:
1. Nombre o razón social del proveedor emisor (proveedorNombre).
2. RIF o identificación fiscal del proveedor (proveedorRif), ej: J-12345678-0 o V-12345678.
3. Número de factura (numeroFactura), correlativo o folio (ej: FAC-00984, 0001234).
4. Número de control (numeroControl) si está presente.
5. Fecha de emisión (fechaFactura) en formato YYYY-MM-DD. Si no tiene año, asume el año actual.
6. Condición de pago (condicionPago): 'contado' o 'credito'.
7. Fecha de vencimiento (fechaVencimiento) en formato YYYY-MM-DD si la factura es a crédito o tiene fecha de vencimiento explícita (ej: "Vence:", "Fecha Vcto:", "Vencimiento:"). Si no tiene fecha explícita pero indica días de crédito (ej: "Crédito 7 días", "Plazo 15 días"), calcula la fecha de vencimiento sumando esos días a fechaFactura.
8. Días de crédito (diasCredito): Número entero de días de crédito concedidos por el proveedor (ej: 7, 14, 15, 21, 30). Si la factura tiene fecha de emisión y fecha de vencimiento, calcula exactamente la diferencia en días entre ambas (por ejemplo: si emite el día 13 y vence el día 20, son exactamente 7 días).
9. Lista completa de renglones o productos facturados (items):
   - codigo_barras: Código de barra numérico, SKU o código de producto impreso. Si no tiene, déjalo como cadena vacía "".
   - descripcion: Nombre completo, marca o descripción del producto.
   - unidad_medida: Presentación ('UND' para unidades/piezas, 'KG' para kilogramos/peso, 'L' para litros, 'PQ' para paquetes/bultos).
   - cantidad: Cantidad adquirida numérica (soporta decimales ej: 0.500, 1.250).
   - precio_unitario: Costo unitario antes o con descuento (en USD o moneda base).
   - subtotal: Subtotal del renglón (cantidad * precio_unitario).
   - exento: booleano (true si el producto está marcado como exento de IVA o tasa 0%, false si está gravado con IVA 16%).
10. Totales de la factura:
   - subtotalNeto: suma de subtotales de todos los renglones.
   - baseImponible: monto sujeto al 16% de IVA.
   - montoExento: monto total exento de IVA (tasa 0%).
   - totalIva: monto total de impuesto IVA (16%).
   - totalFactura: monto total final a pagar de la factura.

Asegúrate de que los cálculos numéricos sean consistentes. Extrae todos los renglones posibles con fidelidad.
`;

const INVOICE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    proveedorNombre: {
      type: Type.STRING,
      description: 'Nombre o razón social del proveedor emisor',
    },
    proveedorRif: {
      type: Type.STRING,
      description: 'RIF o número fiscal del proveedor',
    },
    numeroFactura: {
      type: Type.STRING,
      description: 'Número de factura o serie',
    },
    numeroControl: {
      type: Type.STRING,
      description: 'Número de control fiscal si existe',
    },
    fechaFactura: {
      type: Type.STRING,
      description: 'Fecha de emisión en formato YYYY-MM-DD',
    },
    fechaVencimiento: {
      type: Type.STRING,
      description: 'Fecha de vencimiento en formato YYYY-MM-DD',
    },
    diasCredito: {
      type: Type.INTEGER,
      description: 'Días de crédito entre emisión y vencimiento (ej: 7, 15, 30)',
    },
    condicionPago: {
      type: Type.STRING,
      description: 'Condición de pago: contado o credito',
    },
    items: {
      type: Type.ARRAY,
      description: 'Renglones o productos de la factura',
      items: {
        type: Type.OBJECT,
        properties: {
          codigo_barras: {
            type: Type.STRING,
            description: 'Código de barras o SKU',
          },
          descripcion: {
            type: Type.STRING,
            description: 'Descripción detallada del producto',
          },
          unidad_medida: {
            type: Type.STRING,
            description: 'Unidad de medida: UND, KG, L, PQ',
          },
          cantidad: {
            type: Type.NUMBER,
            description: 'Cantidad numérica facturada',
          },
          precio_unitario: {
            type: Type.NUMBER,
            description: 'Costo unitario del producto',
          },
          subtotal: {
            type: Type.NUMBER,
            description: 'Subtotal del producto',
          },
          exento: {
            type: Type.BOOLEAN,
            description: 'true si es exento de IVA, false si es gravado con IVA 16%',
          },
        },
        required: ['descripcion', 'cantidad', 'precio_unitario', 'subtotal', 'exento'],
      },
    },
    subtotalNeto: {
      type: Type.NUMBER,
      description: 'Subtotal neto de la factura',
    },
    baseImponible: {
      type: Type.NUMBER,
      description: 'Base imponible para IVA 16%',
    },
    montoExento: {
      type: Type.NUMBER,
      description: 'Monto total exento de IVA',
    },
    totalIva: {
      type: Type.NUMBER,
      description: 'Total monto de IVA 16%',
    },
    totalFactura: {
      type: Type.NUMBER,
      description: 'Total final a pagar de la factura',
    },
  },
  required: ['proveedorNombre', 'numeroFactura', 'items', 'totalFactura'],
};

function normalizeParsedInvoiceData(parsedData: any) {
  if (parsedData.condicionPago === 'credito' || parsedData.fechaVencimiento || parsedData.diasCredito) {
    if (!parsedData.condicionPago) parsedData.condicionPago = 'credito';

    const emision = parsedData.fechaFactura ? new Date(parsedData.fechaFactura) : new Date();
    if (parsedData.fechaVencimiento && parsedData.fechaFactura) {
      const vcto = new Date(parsedData.fechaVencimiento);
      const diffDays = Math.round((vcto.getTime() - emision.getTime()) / (1000 * 3600 * 24));
      if (diffDays > 0) {
        parsedData.diasCredito = diffDays;
      }
    } else if (parsedData.diasCredito && parsedData.diasCredito > 0 && parsedData.fechaFactura) {
      const vcto = new Date(emision.getTime() + parsedData.diasCredito * 24 * 3600 * 1000);
      parsedData.fechaVencimiento = vcto.toISOString().split('T')[0];
    } else if (parsedData.condicionPago === 'credito') {
      parsedData.diasCredito = parsedData.diasCredito || 7;
      const vcto = new Date(emision.getTime() + parsedData.diasCredito * 24 * 3600 * 1000);
      parsedData.fechaVencimiento = vcto.toISOString().split('T')[0];
    }
  }
  return parsedData;
}

function mapGeminiInvoiceError(error: any): { status: number; message: string } {
  const rawMsg = String(error?.message || error || '');
  const statusCode = Number(error?.status || error?.statusCode || 0);

  if (rawMsg === 'TIMEOUT_AI_INVOICE') {
    return {
      status: 504,
      message: 'El procesamiento de la factura superó el tiempo máximo de espera (75s). Te sugerimos recortar la foto enfocando los renglones o usar la carga manual asistida.',
    };
  }
  if (rawMsg.includes('GEMINI_API_KEY')) {
    return {
      status: 500,
      message: 'No se encontró la clave GEMINI_API_KEY en el servidor. Verifica la configuración en Settings > Secrets.',
    };
  }
  if (statusCode === 403 || rawMsg.includes('PERMISSION_DENIED') || rawMsg.includes('API_KEY_INVALID') || rawMsg.includes('API key not valid')) {
    return {
      status: 403,
      message: 'La clave de Gemini API no es válida o no tiene permisos. Verifica tu clave en Settings > Secrets.',
    };
  }
  if (statusCode === 429 || rawMsg.includes('RESOURCE_EXHAUSTED') || rawMsg.toLowerCase().includes('quota')) {
    return {
      status: 429,
      message: 'Se alcanzó el límite temporal de consultas a la IA. Espera unos segundos e intenta nuevamente.',
    };
  }
  if (statusCode === 404 || rawMsg.includes('NOT_FOUND')) {
    return {
      status: 502,
      message: 'El modelo de IA solicitado no estuvo disponible temporalmente. Intenta nuevamente en unos segundos.',
    };
  }
  if (statusCode === 503 || rawMsg.includes('503') || rawMsg.includes('UNAVAILABLE') || rawMsg.toLowerCase().includes('high demand') || rawMsg.toLowerCase().includes('overloaded')) {
    return {
      status: 503,
      message: 'El motor de IA está experimentando alta demanda en este momento (503). Reintenta en unos segundos o usa "Ingresar Renglones Directamente".',
    };
  }
  const safeDetail = rawMsg
    .replace(/AIza[0-9A-Za-z_-]+/g, '[KEY]')
    .slice(0, 140)
    .trim();
  return {
    status: 500,
    message: `No se pudo procesar la factura con el asistente de IA.${safeDetail ? ` (${safeDetail})` : ''}`,
  };
}

async function processInvoiceWithGemini(cleanBase64: string, normalizedMime: string, timeoutMs = 75000) {
  const ai = getGenAI();
  const filePart = {
    inlineData: {
      data: cleanBase64,
      mimeType: normalizedMime === 'image/jpg' ? 'image/jpeg' : normalizedMime,
    },
  };

  const runAttempt = async (modelName: string, useMinimalThinking: boolean) => {
    return ai.models.generateContent({
      model: modelName,
      contents: {
        parts: [filePart, { text: INVOICE_PROMPT_TEXT }],
      },
      config: {
        thinkingConfig: {
          thinkingLevel: useMinimalThinking ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
        },
        responseMimeType: 'application/json',
        responseSchema: INVOICE_RESPONSE_SCHEMA,
      },
    });
  };

  const executeWithFallback = async () => {
    const attempts: { model: string; minimal: boolean; delayAfterMs: number }[] = [
      { model: 'gemini-3.1-flash-lite', minimal: true, delayAfterMs: 1200 },
      { model: 'gemini-4-hydrogen', minimal: false, delayAfterMs: 2500 },
      { model: 'gemini-3.1-flash-lite', minimal: true, delayAfterMs: 4500 },
      { model: 'gemini-4-hydrogen', minimal: false, delayAfterMs: 0 },
    ];

    let lastErr: any = null;
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      try {
        return await runAttempt(attempt.model, attempt.minimal);
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '');
        const statusCode = Number(err?.status || err?.statusCode || 0);
        // Do not retry auth/key/bad-input errors
        if (
          msg.includes('GEMINI_API_KEY') ||
          statusCode === 400 ||
          statusCode === 403 ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('API_KEY_INVALID')
        ) {
          throw err;
        }
        console.warn(`[Gemini Invoice Retry ${i + 1}/${attempts.length}] (${attempt.model}):`, msg.slice(0, 180));
        if (attempt.delayAfterMs > 0) {
          await new Promise((r) => setTimeout(r, attempt.delayAfterMs));
        }
      }
    }
    throw lastErr;
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('TIMEOUT_AI_INVOICE')), timeoutMs);
  });

  const response = await Promise.race([executeWithFallback(), timeoutPromise]);
  const rawJson = response.text;
  if (!rawJson) {
    throw new Error('El modelo no devolvió una respuesta de texto con el formato esperado.');
  }

  let cleanedJson = rawJson.trim();
  if (cleanedJson.startsWith('```')) {
    cleanedJson = cleanedJson.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const parsedData = JSON.parse(cleanedJson);
  return normalizeParsedInvoiceData(parsedData);
}

function validateInvoiceUploadInput(body: any): { cleanBase64: string; normalizedMime: string } | { status: number; error: string } {
  const { fileBase64, mimeType } = body || {};
  if (!fileBase64 || !mimeType) {
    return {
      status: 400,
      error: 'Debe proporcionar la imagen o archivo PDF en formato base64 y su tipo MIME.',
    };
  }

  const normalizedMime = String(mimeType).toLowerCase().trim();
  if (!ALLOWED_INVOICE_MIMES.includes(normalizedMime)) {
    return {
      status: 400,
      error: 'Tipo de archivo no permitido. Solo se admiten imágenes JPG, PNG, WEBP o documentos PDF.',
    };
  }

  const cleanBase64 = String(fileBase64).includes(',')
    ? String(fileBase64).split(',')[1]
    : String(fileBase64);

  if (cleanBase64.length > MAX_INVOICE_BASE64_LENGTH) {
    return {
      status: 413,
      error: 'El archivo excede el tamaño máximo permitido de 25MB.',
    };
  }

  return { cleanBase64, normalizedMime };
}

// Asynchronous Job Start endpoint (prevents upstream 504 Gateway Timeouts on large/complex invoices)
app.post('/api/compras/parse-invoice/start', invoiceRateLimiter, (req, res) => {
  const validation = validateInvoiceUploadInput(req.body);
  if ('error' in validation) {
    return res.status(validation.status).json({
      success: false,
      error: validation.error,
    });
  }

  const jobId = crypto.randomUUID();
  const job: InvoiceParseJob = {
    id: jobId,
    status: 'processing',
    createdAt: Date.now(),
  };
  invoiceParseJobs.set(jobId, job);

  // Process in background without holding the HTTP connection open
  processInvoiceWithGemini(validation.cleanBase64, validation.normalizedMime, 75000)
    .then((parsedData) => {
      job.status = 'completed';
      job.data = parsedData;
    })
    .catch((error) => {
      console.error('[Gemini Invoice Async Parse Error]:', error?.message || error);
      const mapped = mapGeminiInvoiceError(error);
      job.status = 'error';
      job.error = mapped.message;
      job.errorStatus = mapped.status;
    });

  return res.status(202).json({
    success: true,
    jobId,
    status: 'processing',
  });
});

// Asynchronous Job Status Polling endpoint (responds immediately in < 5ms)
app.get('/api/compras/parse-invoice/status/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = invoiceParseJobs.get(jobId);
  if (!job) {
    return res.status(404).json({
      success: false,
      error: 'La tarea de escaneo expiró o no fue encontrada. Intenta escanear la factura nuevamente.',
    });
  }

  if (job.status === 'processing') {
    return res.json({
      success: true,
      status: 'processing',
      elapsedMs: Date.now() - job.createdAt,
    });
  }

  if (job.status === 'completed') {
    const data = job.data;
    invoiceParseJobs.delete(jobId);
    return res.json({
      success: true,
      status: 'completed',
      data,
    });
  }

  const errorMessage = job.error || 'No se pudo procesar la factura con IA.';
  const errorStatus = job.errorStatus || 500;
  invoiceParseJobs.delete(jobId);
  return res.json({
    success: false,
    status: 'error',
    error: errorMessage,
    errorStatus,
  });
});

// Synchronous endpoint (kept for direct/legacy callers, upgraded to gemini-4-hydrogen)
app.post('/api/compras/parse-invoice', invoiceRateLimiter, async (req, res) => {
  try {
    const validation = validateInvoiceUploadInput(req.body);
    if ('error' in validation) {
      return res.status(validation.status).json({
        success: false,
        error: validation.error,
      });
    }

    const parsedData = await processInvoiceWithGemini(validation.cleanBase64, validation.normalizedMime, 55000);
    return res.json({
      success: true,
      data: parsedData,
    });
  } catch (error: any) {
    console.error('[Gemini Invoice Parse Error]:', error?.message || error);
    const mapped = mapGeminiInvoiceError(error);
    return res.status(mapped.status).json({
      success: false,
      error: mapped.message,
    });
  }
});

// JSON 404 handler for undefined API routes (ensures programmatic clients receive JSON, while browsers redirect to /)
app.all(['/api/*', '/api'], (req, res) => {
  const acceptHeader = String(req.headers.accept || '');
  const isBrowser = (req.method === 'GET' || req.method === 'HEAD') && acceptHeader.includes('text/html') && !req.xhr && !req.headers['x-requested-with'];
  if (isBrowser) {
    return res.redirect('/');
  }
  res.status(404).json({
    success: false,
    error: `Ruta de API no encontrada: ${req.method} ${req.path}`,
  });
});

// Vite middleware setup
async function startServer() {
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.argv.some(arg => arg.includes('server.cjs')) ||
    (typeof __filename !== 'undefined' && __filename.endsWith('server.cjs'));

  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: {
          ignored: ['**/data/**', '**/server_db.json'],
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT} [Modo: ${isProduction ? 'Producción' : 'Desarrollo'}]`);
  });
}

startServer();

