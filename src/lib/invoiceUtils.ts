import {
  Compra,
  CuentaPorPagar,
  DetalleCompra,
  InventarioItem,
  Producto,
  Sucursal,
} from '../types';

export interface NormalizedParsedItem {
  codigo_barras: string;
  descripcion: string;
  unidad_medida: string;
  cantidad: number;
  precio_unitario: number;
  subtotal: number;
  exento: boolean;
  pvp_sugerido?: number;
}

export interface NormalizedParsedInvoice {
  proveedorNombre: string;
  proveedorRif: string;
  numeroFactura: string;
  numeroControl: string;
  fechaFactura: string;
  fechaVencimiento?: string;
  diasCredito?: number;
  condicionPago: 'contado' | 'credito';
  items: NormalizedParsedItem[];
  subtotalNeto: number;
  baseImponible: number;
  montoExento: number;
  totalIva: number;
  totalFactura: number;
}

/**
 * Convierte cualquier valor numérico o string de moneda/decimal (ej. "12,50", "$1,250.50")
 * en un número finito válido o retorna el fallback especificado.
 */
export function toFiniteNumber(val: unknown, fallback = 0): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val !== 'string') {
    return fallback;
  }

  let cleaned = val.trim().replace(/[^\d.,-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === ',') {
    return fallback;
  }

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      // Formato europeo/venezolano: 1.250,50
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato US: 1,250.50
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    const commaCount = (cleaned.match(/,/g) || []).length;
    if (commaCount === 1) {
      cleaned = cleaned.replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  }

  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Normaliza la condición de pago tolerando mayúsculas, tildes y sinónimos de facturas IA.
 */
export function normalizeCondicionPago(
  raw: unknown,
  fallback: 'contado' | 'credito' = 'credito'
): 'contado' | 'credito' {
  if (typeof raw !== 'string') return fallback;
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  if (!normalized) return fallback;

  if (
    normalized === 'contado' ||
    normalized.includes('contado') ||
    normalized.includes('efectivo') ||
    normalized === 'cash' ||
    normalized.includes('inmediat') ||
    normalized.includes('pagad') ||
    normalized.includes('pago movil') ||
    normalized.includes('transferencia') ||
    normalized.includes('zelle')
  ) {
    return 'contado';
  }

  if (
    normalized === 'credito' ||
    normalized.includes('cred') ||
    normalized.includes('plazo') ||
    normalized.includes('por pagar') ||
    normalized.includes('cuota') ||
    normalized.includes('vence')
  ) {
    return 'credito';
  }

  return fallback;
}

/**
 * Normaliza la unidad de medida a las presentaciones soportadas por el catálogo POS.
 */
export function normalizeUnidadMedida(raw: unknown): 'UND' | 'KG' | 'L' | 'PQ' {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!s) return 'UND';
  if (s === 'KG' || s === 'KGS' || s.includes('KILO') || s === 'GR' || s === 'G') return 'KG';
  if (s === 'L' || s === 'LT' || s === 'LTS' || s.includes('LITRO') || s === 'ML') return 'L';
  if (
    s === 'PQ' ||
    s === 'PAQ' ||
    s.includes('PAQUETE') ||
    s.includes('BULTO') ||
    s.includes('CAJA') ||
    s === 'CJ' ||
    s === 'SACO'
  ) {
    return 'PQ';
  }
  return 'UND';
}

function parseExentoFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw === 1;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === 'true' || s === 'exento' || s === 'e' || s === '0%' || s === 'si' || s === 'sí';
  }
  return false;
}

/**
 * Parsea fechas YYYY-MM-DD o DD/MM/YYYY de manera segura sin lanzar excepciones.
 */
export function parseSafeDateYmd(raw: unknown, fallbackYmd?: string): string {
  const today = fallbackYmd !== undefined ? fallbackYmd : new Date().toISOString().split('T')[0];
  if (typeof raw !== 'string') return today;
  const s = raw.trim();
  if (!s) return today;

  // YYYY-MM-DD (or ISO string starting with YYYY-MM-DD)
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    if (
      !Number.isNaN(dt.getTime()) &&
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return dt.toISOString().split('T')[0];
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    let year = Number(dmyMatch[3]);
    if (year < 100) year += 2000;
    const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    if (
      !Number.isNaN(dt.getTime()) &&
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return dt.toISOString().split('T')[0];
    }
  }

  const fallbackParsed = new Date(s);
  if (!Number.isNaN(fallbackParsed.getTime())) {
    return fallbackParsed.toISOString().split('T')[0];
  }
  return today;
}

export function addDaysToYmd(baseYmd: string, days: number): string {
  const safeYmd = parseSafeDateYmd(baseYmd);
  const baseDate = new Date(`${safeYmd}T12:00:00Z`);
  const safeDays = Math.max(1, Math.round(toFiniteNumber(days, 7)));
  const target = new Date(baseDate.getTime() + safeDays * 24 * 3600 * 1000);
  return target.toISOString().split('T')[0];
}

/**
 * Genera un código SKU único garantizando que no colisione con el catálogo ni con otros ítems de la misma factura.
 */
export function generateUniqueSku(
  usedCodes: Set<string>,
  seedIndex = 0,
  baseStamp?: string
): string {
  const stamp = baseStamp || Date.now().toString().slice(-6);
  let attempt = seedIndex + 1;
  while (attempt < 100000) {
    const candidate = `SKU-${stamp}-${String(attempt).padStart(2, '0')}`;
    const key = candidate.toLowerCase();
    if (!usedCodes.has(key)) {
      usedCodes.add(key);
      return candidate;
    }
    attempt++;
  }
  const fallback = `SKU-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  usedCodes.add(fallback.toLowerCase());
  return fallback;
}

/**
 * Resuelve la sucursal destino por defecto priorizando el ID preferido, luego almacén/oficina, luego la primera sucursal.
 */
export function resolveDefaultSucursalId(
  sucursales: Sucursal[],
  preferredId = 3
): number {
  if (!Array.isArray(sucursales) || sucursales.length === 0) {
    return preferredId;
  }
  const exact = sucursales.find((s) => s.id === preferredId);
  if (exact) return exact.id;
  const oficina = sucursales.find((s) => s.tipo === 'oficina');
  if (oficina) return oficina.id;
  return sucursales[0].id;
}

/**
 * Normaliza integralmente la factura extraída por IA (backend y frontend) para garantizar tipos numéricos,
 * subtotales consistentes, condición de pago estandarizada y fechas válidas.
 */
export function normalizeParsedInvoiceData(rawData: any): NormalizedParsedInvoice {
  const raw = rawData && typeof rawData === 'object' ? rawData : {};
  const todayYmd = new Date().toISOString().split('T')[0];
  const fechaFactura = parseSafeDateYmd(raw.fechaFactura, todayYmd);

  const rawDiasCredito = Math.round(toFiniteNumber(raw.diasCredito, 0));
  const rawFechaVencimiento =
    typeof raw.fechaVencimiento === 'string' && raw.fechaVencimiento.trim()
      ? parseSafeDateYmd(raw.fechaVencimiento, '')
      : '';

  const hasCreditSignals =
    rawDiasCredito > 0 || (Boolean(rawFechaVencimiento) && rawFechaVencimiento > fechaFactura);

  const condicionPago = normalizeCondicionPago(
    raw.condicionPago,
    hasCreditSignals ? 'credito' : 'credito'
  );

  let diasCredito = rawDiasCredito;
  let fechaVencimiento = rawFechaVencimiento || undefined;

  if (condicionPago === 'credito') {
    if (fechaVencimiento) {
      const emisionMs = new Date(`${fechaFactura}T12:00:00Z`).getTime();
      const vctoMs = new Date(`${fechaVencimiento}T12:00:00Z`).getTime();
      const diff = Math.round((vctoMs - emisionMs) / (1000 * 3600 * 24));
      if (diff > 0) {
        diasCredito = diff;
      } else {
        fechaVencimiento = undefined;
      }
    }
    if (!diasCredito || diasCredito <= 0) {
      diasCredito = 7;
    }
    if (!fechaVencimiento) {
      fechaVencimiento = addDaysToYmd(fechaFactura, diasCredito);
    }
  } else {
    diasCredito = undefined as any;
    fechaVencimiento = undefined;
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: NormalizedParsedItem[] = rawItems.map((item: any, idx: number) => {
    const qtyRaw = toFiniteNumber(item?.cantidad, 1);
    const cantidad = qtyRaw > 0 ? +qtyRaw.toFixed(3) : 1;

    let precioUnitario = toFiniteNumber(item?.precio_unitario, 0);
    const rawSubtotal = toFiniteNumber(item?.subtotal, 0);
    if (precioUnitario <= 0 && rawSubtotal > 0 && cantidad > 0) {
      precioUnitario = +(rawSubtotal / cantidad).toFixed(4);
    }
    precioUnitario = Math.max(0, precioUnitario);

    const subtotal =
      precioUnitario > 0
        ? +(cantidad * precioUnitario).toFixed(2)
        : Math.max(0, +rawSubtotal.toFixed(2));

    const pvpRaw = toFiniteNumber(item?.pvp_sugerido, 0);
    const exento = parseExentoFlag(item?.exento);
    const descripcion =
      typeof item?.descripcion === 'string' && item.descripcion.trim()
        ? item.descripcion.trim()
        : `Producto Facturado #${idx + 1}`;
    const codigo_barras =
      typeof item?.codigo_barras === 'string' ? item.codigo_barras.trim() : '';

    return {
      codigo_barras,
      descripcion,
      unidad_medida: normalizeUnidadMedida(item?.unidad_medida),
      cantidad,
      precio_unitario: precioUnitario,
      subtotal,
      exento,
      ...(pvpRaw > 0 ? { pvp_sugerido: +pvpRaw.toFixed(2) } : {}),
    };
  });

  const subtotalNeto = +items.reduce((acc, i) => acc + i.subtotal, 0).toFixed(2);
  const baseImponible = +items
    .filter((i) => !i.exento)
    .reduce((acc, i) => acc + i.subtotal, 0)
    .toFixed(2);
  const montoExento = +items
    .filter((i) => i.exento)
    .reduce((acc, i) => acc + i.subtotal, 0)
    .toFixed(2);
  const totalIva = +(baseImponible * 0.16).toFixed(2);
  const totalFactura = +(baseImponible + totalIva + montoExento).toFixed(2);

  return {
    proveedorNombre:
      typeof raw.proveedorNombre === 'string' && raw.proveedorNombre.trim()
        ? raw.proveedorNombre.trim()
        : 'Proveedor de la Factura',
    proveedorRif:
      typeof raw.proveedorRif === 'string' ? raw.proveedorRif.trim() : '',
    numeroFactura:
      typeof raw.numeroFactura === 'string' ? raw.numeroFactura.trim() : '',
    numeroControl:
      typeof raw.numeroControl === 'string' ? raw.numeroControl.trim() : '',
    fechaFactura,
    fechaVencimiento,
    diasCredito: condicionPago === 'credito' ? diasCredito : undefined,
    condicionPago,
    items,
    subtotalNeto,
    baseImponible,
    montoExento,
    totalIva,
    totalFactura,
  };
}

/**
 * Retorna el próximo ID numérico seguro de un arreglo sin ser afectado por valores corruptos o borrados.
 */
export function getSafeNextNumericId(items: { id?: unknown }[]): number {
  const maxId = items.reduce((max, item) => {
    const idNum = Number(item?.id);
    return Number.isFinite(idNum) && idNum > max ? idNum : max;
  }, 0);
  return maxId + 1;
}

/**
 * Construye los renglones `DetalleCompra[]` y los productos nuevos del catálogo garantizando SKUs e IDs únicos
 * incluso cuando múltiples renglones llegan sin código de barras.
 */
export function prepareCatalogAndDetallesFromParsedItems(
  items: NormalizedParsedItem[],
  existingCatalog: Producto[]
): { detalles: DetalleCompra[]; newCatalogProducts: Producto[] } {
  const usedBarcodes = new Set<string>(
    existingCatalog
      .map((p) => (p.codigo_barras || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const skuStamp = Date.now().toString().slice(-6);
  let nextProdId = getSafeNextNumericId(existingCatalog);

  const newCatalogProducts: Producto[] = [];
  const allKnownProducts: Producto[] = [...existingCatalog];

  const detalles: DetalleCompra[] = items.map((item, idx) => {
    const trimmedDesc = (item.descripcion || '').trim() || `Producto Facturado #${idx + 1}`;
    const rawBarcode = (item.codigo_barras || '').trim();

    // Buscar primero en catálogo existente + productos creados en líneas previas de la misma factura
    const existing = allKnownProducts.find(
      (p) =>
        (rawBarcode &&
          (p.codigo_barras || '').trim().toLowerCase() === rawBarcode.toLowerCase()) ||
        p.nombre.trim().toLowerCase() === trimmedDesc.toLowerCase()
    );

    const qty = Math.max(0, toFiniteNumber(item.cantidad, 0));
    const cost = Math.max(0, toFiniteNumber(item.precio_unitario, 0));
    const subtotal = +(qty * cost).toFixed(2);
    const pvp =
      toFiniteNumber(item.pvp_sugerido, 0) > 0
        ? +toFiniteNumber(item.pvp_sugerido, 0).toFixed(2)
        : existing && existing.precio > 0
        ? existing.precio
        : +(cost * 1.3).toFixed(2);
    const exento = Boolean(item.exento);
    const unit = normalizeUnidadMedida(item.unidad_medida);

    let prodId: number;
    let finalBarcode: string;

    if (existing) {
      prodId = existing.id;
      finalBarcode =
        rawBarcode ||
        (existing.codigo_barras || '').trim() ||
        generateUniqueSku(usedBarcodes, idx, skuStamp);
      usedBarcodes.add(finalBarcode.toLowerCase());
    } else {
      prodId = nextProdId++;
      if (rawBarcode && !usedBarcodes.has(rawBarcode.toLowerCase())) {
        finalBarcode = rawBarcode;
        usedBarcodes.add(rawBarcode.toLowerCase());
      } else {
        finalBarcode = generateUniqueSku(usedBarcodes, idx, skuStamp);
      }

      const newProd: Producto = {
        id: prodId,
        codigo_barras: finalBarcode,
        nombre: trimmedDesc,
        precio: pvp,
        costo: cost,
        unidad_medida: unit,
        exento_iva: exento,
      };
      newCatalogProducts.push(newProd);
      allKnownProducts.push(newProd);
    }

    const itemIva = exento ? 0 : +(subtotal * 0.16).toFixed(2);

    return {
      productoId: prodId,
      productoNombre: trimmedDesc,
      codigo_barras: finalBarcode,
      unidad_medida: unit,
      cantidad: qty,
      costoUnitario: cost,
      precioVenta: pvp,
      subtotal,
      exentoIva: exento,
      montoIva: itemIva,
    };
  });

  return { detalles, newCatalogProducts };
}

/**
 * Aplica de forma pura e inmune a NaN/strings los productos nuevos y actualizaciones de costo/PVP al catálogo.
 */
export function applyCompraToProductos(
  prevProds: Producto[],
  compraData: Pick<Compra, 'detalles'>,
  newCatalogProducts?: Producto[]
): { nextProds: Producto[]; touchedProducts: Producto[] } {
  let nextProds = [...prevProds];
  const touchedIds = new Set<number>();

  if (Array.isArray(newCatalogProducts) && newCatalogProducts.length > 0) {
    newCatalogProducts.forEach((np) => {
      const normalizedBarcode = (np.codigo_barras || '').trim().toLowerCase();
      const existsById = nextProds.some((p) => p.id === np.id);
      const existsByBarcode =
        normalizedBarcode.length > 0 &&
        nextProds.some((p) => (p.codigo_barras || '').trim().toLowerCase() === normalizedBarcode);

      if (!existsById && !existsByBarcode) {
        nextProds.push({
          ...np,
          precio: toFiniteNumber(np.precio, 0),
          costo: toFiniteNumber(np.costo, 0),
        });
        touchedIds.add(np.id);
      }
    });
  }

  const detalles = Array.isArray(compraData.detalles) ? compraData.detalles : [];
  nextProds = nextProds.map((prod) => {
    const prodBarcode = (prod.codigo_barras || '').trim().toLowerCase();
    const boughtItem = detalles.find(
      (d) =>
        Number(d.productoId) === Number(prod.id) ||
        (prodBarcode &&
          (d.codigo_barras || '').trim().toLowerCase() === prodBarcode)
    );
    if (boughtItem) {
      const nextCosto = toFiniteNumber(boughtItem.costoUnitario, prod.costo || 0);
      const candidatePvp = toFiniteNumber(boughtItem.precioVenta, 0);
      touchedIds.add(prod.id);
      return {
        ...prod,
        costo: nextCosto,
        precio: candidatePvp > 0 ? candidatePvp : toFiniteNumber(prod.precio, 0),
        unidad_medida: boughtItem.unidad_medida || prod.unidad_medida || 'UND',
        exento_iva: boughtItem.exentoIva !== undefined ? boughtItem.exentoIva : prod.exento_iva,
      };
    }
    return prod;
  });

  const touchedProducts = nextProds.filter((p) => touchedIds.has(p.id));
  return { nextProds, touchedProducts };
}

/**
 * Incrementa o crea filas de inventario en la sucursal destino manejando con seguridad strings/NaN/duplicados.
 */
export function applyCompraToInventory(
  prevInv: InventarioItem[],
  sucursalId: number,
  detalles: DetalleCompra[]
): InventarioItem[] {
  const nextInv = [...prevInv];
  let nextInvId = getSafeNextNumericId(nextInv);
  const safeSucursalId = Number(sucursalId);

  (Array.isArray(detalles) ? detalles : []).forEach((boughtItem) => {
    const prodId = Number(boughtItem.productoId);
    const qty = Math.max(0, toFiniteNumber(boughtItem.cantidad, 0));
    if (!Number.isFinite(prodId) || qty <= 0) return;

    const existingIdx = nextInv.findIndex(
      (i) => Number(i.sucursal_id) === safeSucursalId && Number(i.producto_id) === prodId
    );

    if (existingIdx >= 0) {
      const curStock = toFiniteNumber(nextInv[existingIdx].stock, 0);
      nextInv[existingIdx] = {
        ...nextInv[existingIdx],
        stock: +(curStock + qty).toFixed(3),
      };
    } else {
      nextInv.push({
        id: nextInvId++,
        sucursal_id: safeSucursalId,
        producto_id: prodId,
        stock: +qty.toFixed(3),
      });
    }
  });

  return nextInv;
}

/**
 * Construye la Cuenta por Pagar cuando la condición normalizada de la compra es crédito.
 */
export function buildCxpFromCompra(
  compra: Compra,
  targetProvId: number,
  targetProvNombre: string,
  existingCxpList: CuentaPorPagar[]
): CuentaPorPagar | null {
  if (normalizeCondicionPago(compra.condicionPago, 'contado') !== 'credito') {
    return null;
  }

  const totalNum = Math.max(0, toFiniteNumber(compra.total, 0));
  const fechaEmision = parseSafeDateYmd(compra.fecha);
  const dias = Math.max(1, Math.round(toFiniteNumber(compra.diasCredito, 7)));
  const vcto = compra.fechaVencimiento
    ? parseSafeDateYmd(compra.fechaVencimiento, addDaysToYmd(fechaEmision, dias))
    : addDaysToYmd(fechaEmision, dias);

  return {
    id: Math.max(getSafeNextNumericId(existingCxpList), Date.now()),
    proveedorId: targetProvId,
    proveedorNombre: targetProvNombre,
    compraId: compra.id,
    numeroFactura: compra.numeroFactura || `FAC-${compra.id}`,
    fechaEmision: compra.fecha || new Date().toISOString(),
    fechaVencimiento: vcto,
    montoTotal: +totalNum.toFixed(2),
    saldoRestante: +totalNum.toFixed(2),
    estado: 'pendiente',
    pagos: [],
    tasaRecepcion: compra.tasaRecepcion,
    pagarATasaRecepcion: compra.pagarATasaRecepcion,
  };
}
