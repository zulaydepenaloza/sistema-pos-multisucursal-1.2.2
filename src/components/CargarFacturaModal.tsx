import React, { useState, useRef, useEffect } from 'react';
import {
  FileUp,
  Sparkles,
  UploadCloud,
  CheckCircle2,
  AlertTriangle,
  X,
  Trash2,
  Plus,
  RefreshCw,
  Barcode,
  Calendar,
  DollarSign,
  FileText,
  Tag,
  Scale,
  Check,
  Building2,
  ArrowRight,
  GripHorizontal,
  Package,
} from 'lucide-react';
import { Compra, Proveedor, Producto, Sucursal, Usuario, DetalleCompra } from '../types';
import { formatUSD, formatBs } from '../lib/currency';
import { findMatchingProveedor } from '../lib/validations';
import { WholesalePackConverter } from './WholesalePackConverter';
import { ensurePosSessionToken, buildPosAuthHeaders } from '../lib/posSession';
import { fetchApi } from '../lib/apiFetch';
import {
  addDaysToYmd,
  generateUniqueSku,
  normalizeCondicionPago,
  normalizeParsedInvoiceData,
  NormalizedParsedItem,
  prepareCatalogAndDetallesFromParsedItems,
  resolveDefaultSucursalId,
  toFiniteNumber,
} from '../lib/invoiceUtils';

interface ParsedItem {
  codigo_barras?: string;
  descripcion: string;
  unidad_medida?: 'UND' | 'KG' | 'L' | 'PQ' | string;
  cantidad: number;
  precio_unitario: number;
  subtotal: number;
  exento: boolean;
  pvp_sugerido?: number;
}

interface ParsedInvoiceData {
  proveedorNombre: string;
  proveedorRif?: string;
  numeroFactura: string;
  numeroControl?: string;
  fechaFactura?: string;
  fechaVencimiento?: string;
  diasCredito?: number;
  condicionPago?: 'contado' | 'credito';
  items: ParsedItem[];
  subtotalNeto?: number;
  baseImponible?: number;
  montoExento?: number;
  totalIva?: number;
  totalFactura?: number;
}

interface CargarFacturaModalProps {
  isOpen: boolean;
  onClose: () => void;
  proveedores: Proveedor[];
  productos: Producto[];
  sucursales: Sucursal[];
  tasaCambio: number;
  currentUser: Usuario | null;
  onApplyToManualCompra: (data: {
    proveedorId: number;
    proveedorNombre: string;
    sucursalId: number;
    numeroFactura: string;
    numeroControl: string;
    fechaFactura: string;
    fechaVencimiento?: string;
    diasCredito?: number;
    condicionPago: 'credito' | 'contado';
    items: DetalleCompra[];
    newProducts: Producto[];
  }) => void;
  onRegistrarCompraDirecta: (compraData: Omit<Compra, 'id'>, newCatalogProducts?: Producto[]) => void;
  onAddProveedor?: (nuevoProv: Omit<Proveedor, 'id'>) => Proveedor | void;
}

// Realistic sample invoice for testing without requiring a physical camera / file
const SAMPLE_INVOICE_DATA: ParsedInvoiceData = {
  proveedorNombre: 'Distribuidora Polar & Alimentos C.A.',
  proveedorRif: 'J-00041372-8',
  numeroFactura: `FAC-${Math.floor(10000 + Math.random() * 90000)}`,
  numeroControl: `00-${Math.floor(1000 + Math.random() * 9000)}`,
  fechaFactura: new Date().toISOString().split('T')[0],
  condicionPago: 'credito',
  items: [
    {
      codigo_barras: '759100100101',
      descripcion: 'Harina PAN Maíz Blanco 1kg',
      unidad_medida: 'KG',
      cantidad: 24,
      precio_unitario: 1.15,
      subtotal: 27.60,
      exento: true,
      pvp_sugerido: 1.50,
    },
    {
      codigo_barras: '759100200202',
      descripcion: 'Arroz Primor Tradicional 1kg',
      unidad_medida: 'KG',
      cantidad: 30,
      precio_unitario: 1.20,
      subtotal: 36.00,
      exento: true,
      pvp_sugerido: 1.65,
    },
    {
      codigo_barras: '759100300303',
      descripcion: 'Aceite Mazeite Puro de Maíz 1L',
      unidad_medida: 'L',
      cantidad: 15,
      precio_unitario: 2.80,
      subtotal: 42.00,
      exento: true,
      pvp_sugerido: 3.50,
    },
    {
      codigo_barras: '759100400404',
      descripcion: 'Refresco Pepsi Cola 2 Litros',
      unidad_medida: 'UND',
      cantidad: 18,
      precio_unitario: 1.50,
      subtotal: 27.00,
      exento: false, // Gravado IVA 16%
      pvp_sugerido: 2.20,
    },
    {
      codigo_barras: '759100500505',
      descripcion: 'Detergente Las Llaves Multiuso 1kg',
      unidad_medida: 'UND',
      cantidad: 12,
      precio_unitario: 1.85,
      subtotal: 22.20,
      exento: false, // Gravado IVA 16%
      pvp_sugerido: 2.60,
    },
  ],
  subtotalNeto: 154.80,
  baseImponible: 49.20,
  montoExento: 105.60,
  totalIva: 7.87,
  totalFactura: 162.67,
};

export const CargarFacturaModal: React.FC<CargarFacturaModalProps> = ({
  isOpen,
  onClose,
  proveedores,
  productos,
  sucursales,
  tasaCambio,
  currentUser,
  onApplyToManualCompra,
  onRegistrarCompraDirecta,
  onAddProveedor,
}) => {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [parsedData, setParsedData] = useState<ParsedInvoiceData | null>(null);

  // Form fields for verification once parsed
  const [selectedProveedorId, setSelectedProveedorId] = useState<number | 'new'>(proveedores[0]?.id || 1);
  const [newProveedorNombre, setNewProveedorNombre] = useState('');
  const [newProveedorRif, setNewProveedorRif] = useState('');
  const [selectedSucursalId, setSelectedSucursalId] = useState<number>(() =>
    resolveDefaultSucursalId(sucursales, 3)
  );
  const [editNumeroFactura, setEditNumeroFactura] = useState('');
  const [editNumeroControl, setEditNumeroControl] = useState('');
  const [editFechaFactura, setEditFechaFactura] = useState('');
  const [editCondicionPago, setEditCondicionPago] = useState<'contado' | 'credito'>('credito');
  const [editDiasCredito, setEditDiasCredito] = useState<number>(7);
  const [editFechaVencimiento, setEditFechaVencimiento] = useState<string>('');
  const [editItems, setEditItems] = useState<NormalizedParsedItem[]>([]);
  const [convertItemIndex, setConvertItemIndex] = useState<number | null>(null);
  const [showPhotoPreviewInReview, setShowPhotoPreviewInReview] = useState<boolean>(true);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [editingCell, setEditingCell] = useState<{
    idx: number;
    field: 'cantidad' | 'precio_unitario' | 'pvp_sugerido';
    raw: string;
  } | null>(null);

  // Helper: sync due date when credit days change
  const handleSetDiasCredito = (days: number) => {
    const validDays = Math.max(1, days);
    setEditDiasCredito(validDays);
    const baseDate = editFechaFactura ? new Date(editFechaFactura + 'T12:00:00Z') : new Date();
    const vcto = new Date(baseDate.getTime() + validDays * 24 * 3600 * 1000);
    setEditFechaVencimiento(vcto.toISOString().split('T')[0]);
  };

  // Helper: sync credit days when user picks a date from calendar
  const handleFechaVencimientoChange = (vctoStr: string) => {
    setEditFechaVencimiento(vctoStr);
    if (vctoStr && editFechaFactura) {
      const emisionDate = new Date(editFechaFactura + 'T12:00:00Z');
      const vctoDate = new Date(vctoStr + 'T12:00:00Z');
      const diffDays = Math.round((vctoDate.getTime() - emisionDate.getTime()) / (1000 * 3600 * 24));
      if (diffDays > 0) {
        setEditDiasCredito(diffDays);
      }
    }
  };

  // Helper: sync due date when invoice emission date changes
  const handleFechaFacturaChange = (emisionStr: string) => {
    setEditFechaFactura(emisionStr);
    if (emisionStr && editDiasCredito > 0) {
      const baseDate = new Date(emisionStr + 'T12:00:00Z');
      const vcto = new Date(baseDate.getTime() + editDiasCredito * 24 * 3600 * 1000);
      setEditFechaVencimiento(vcto.toISOString().split('T')[0]);
    }
  };

  // Drag & drop state
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeRunIdRef = useRef<number>(0);

  useEffect(() => {
    if (sucursales.length > 0 && !sucursales.some((s) => s.id === selectedSucursalId)) {
      setSelectedSucursalId(resolveDefaultSucursalId(sucursales, 3));
    }
  }, [sucursales, selectedSucursalId]);

  useEffect(() => {
    if (!isOpen) {
      activeRunIdRef.current += 1;
      setIsProcessing(false);
      setProcessingStatus('');
      setParsedData(null);
      setSelectedFile(null);
      setFilePreview(null);
      setEditItems([]);
      setErrorMessage(null);
      setValidationError(null);
      setConvertItemIndex(null);
      setEditingCell(null);
      setIsSubmitting(false);
    } else {
      setSelectedSucursalId((prev) =>
        sucursales.some((s) => s.id === prev) ? prev : resolveDefaultSucursalId(sucursales, 3)
      );
    }
    return () => {
      activeRunIdRef.current += 1;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleFileChange = (file: File) => {
    setErrorMessage(null);
    setSelectedFile(file);

    if (file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = (e) => {
        setFilePreview(e.target?.result as string);
      };
      reader.readAsDataURL(file);
    } else {
      setFilePreview(null);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileChange(e.dataTransfer.files[0]);
    }
  };

  const setupParsedData = (rawData: ParsedInvoiceData) => {
    const normalized = normalizeParsedInvoiceData(rawData);
    setValidationError(null);
    setEditingCell(null);
    setParsedData(normalized);
    setEditNumeroFactura(normalized.numeroFactura || `FAC-${Math.floor(1000 + Math.random() * 9000)}`);
    setEditNumeroControl(normalized.numeroControl || '');

    const emisionStr = normalized.fechaFactura || new Date().toISOString().split('T')[0];
    setEditFechaFactura(emisionStr);
    setEditCondicionPago(normalized.condicionPago);

    const days = normalized.diasCredito && normalized.diasCredito > 0 ? normalized.diasCredito : 7;
    const vctoStr = normalized.fechaVencimiento || addDaysToYmd(emisionStr, days);

    setEditDiasCredito(days);
    setEditFechaVencimiento(vctoStr);

    const provNombre = (normalized.proveedorNombre || 'Proveedor de la Factura').trim();
    const matchingProv = findMatchingProveedor(proveedores, provNombre, normalized.proveedorRif);

    if (matchingProv) {
      setSelectedProveedorId(matchingProv.id);
      setNewProveedorNombre('');
      setNewProveedorRif('');
    } else {
      setSelectedProveedorId('new');
      setNewProveedorNombre(provNombre);
      setNewProveedorRif(normalized.proveedorRif || 'J-00000000-0');
    }

    const usedCodes = new Set<string>(
      productos.map((p) => (p.codigo_barras || '').trim().toLowerCase()).filter(Boolean)
    );
    const skuStamp = Date.now().toString().slice(-6);

    const mappedItems: NormalizedParsedItem[] = normalized.items.map((item, idx) => {
      const desc = item.descripcion.trim() || `Producto Facturado #${idx + 1}`;
      const rawCode = (item.codigo_barras || '').trim();
      const existing = productos.find(
        (p) =>
          (rawCode && (p.codigo_barras || '').trim().toLowerCase() === rawCode.toLowerCase()) ||
          p.nombre.trim().toLowerCase() === desc.toLowerCase()
      );

      let finalBarcode = rawCode || (existing?.codigo_barras || '').trim();
      if (!finalBarcode) {
        finalBarcode = generateUniqueSku(usedCodes, idx, skuStamp);
      } else {
        usedCodes.add(finalBarcode.toLowerCase());
      }

      const qty = Math.max(0, toFiniteNumber(item.cantidad, 1));
      const unitCost = Math.max(0, toFiniteNumber(item.precio_unitario, 0));
      const subtotal = +(qty * unitCost).toFixed(2);
      const pvp =
        toFiniteNumber(item.pvp_sugerido, 0) > 0
          ? +toFiniteNumber(item.pvp_sugerido, 0).toFixed(2)
          : existing && existing.precio > 0
          ? existing.precio
          : +(unitCost * 1.3).toFixed(2);

      return {
        ...item,
        descripcion: desc,
        codigo_barras: finalBarcode,
        cantidad: qty,
        precio_unitario: unitCost,
        subtotal,
        pvp_sugerido: pvp,
      };
    });

    setEditItems(mappedItems);
  };

  // Client-side image optimization (rescales giant phone/camera/WhatsApp photos down to max 1600px with crisp 0.88 JPEG compression)
  const optimizeImageFile = async (file: File): Promise<{ base64: string; mimeType: string }> => {
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ base64: reader.result as string, mimeType: 'application/pdf' });
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
    }

    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const MAX_DIM = 1400; // Crisp OCR resolution while keeping payload ~150-250KB for instant upload
          let { width, height } = img;
          if (width > MAX_DIM || height > MAX_DIM) {
            if (width > height) {
              height = Math.round((height * MAX_DIM) / width);
              width = MAX_DIM;
            } else {
              width = Math.round((width * MAX_DIM) / height);
              height = MAX_DIM;
            }
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);
            const compressed = canvas.toDataURL('image/jpeg', 0.84);
            resolve({ base64: compressed, mimeType: 'image/jpeg' });
          } else {
            resolve({ base64: e.target?.result as string, mimeType: file.type || 'image/jpeg' });
          }
        };
        img.onerror = () => {
          resolve({ base64: e.target?.result as string, mimeType: file.type || 'image/jpeg' });
        };
        img.src = e.target?.result as string;
      };
      reader.onerror = () => {
        resolve({ base64: '', mimeType: file.type || 'image/jpeg' });
      };
      reader.readAsDataURL(file);
    });
  };

  // Immediate manual entry mode preserving the uploaded invoice thumbnail as reference
  const handleStartManualFromPhoto = () => {
    setErrorMessage(null);
    setupParsedData({
      proveedorNombre: 'Proveedor de la Factura',
      proveedorRif: 'J-00000000-0',
      numeroFactura: `FAC-${Math.floor(1000 + Math.random() * 9000)}`,
      numeroControl: '',
      fechaFactura: new Date().toISOString().split('T')[0],
      condicionPago: 'credito',
      diasCredito: 7,
      items: [
        {
          codigo_barras: `SKU-${Date.now().toString().slice(-6)}`,
          descripcion: 'Primer Producto',
          unidad_medida: 'UND',
          cantidad: 1,
          precio_unitario: 1.0,
          subtotal: 1.0,
          exento: false,
          pvp_sugerido: 1.3,
        },
      ],
    });
  };

  // Process uploaded image or PDF using async backend job queue + polling (avoids proxy 504 Gateway Timeouts)
  const handleProcessInvoice = async () => {
    if (!selectedFile) {
      setErrorMessage('Por favor selecciona una imagen o documento PDF de la factura.');
      return;
    }

    const runId = ++activeRunIdRef.current;
    setIsProcessing(true);
    setErrorMessage(null);
    setProcessingStatus('Optimizando imagen para envío rápido...');

    const startController = new AbortController();
    const startTimeoutId = setTimeout(() => startController.abort(), 20000);

    try {
      const { base64, mimeType } = await optimizeImageFile(selectedFile);
      if (runId !== activeRunIdRef.current) return;

      await ensurePosSessionToken(currentUser);

      setProcessingStatus('Enviando factura al motor de lectura IA...');

      const startResponse = await fetchApi('/api/compras/parse-invoice/start', {
        method: 'POST',
        headers: buildPosAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          fileBase64: base64,
          mimeType,
        }),
        signal: startController.signal,
      });

      clearTimeout(startTimeoutId);

      const startText = await startResponse.text();
      let startJson: any = null;
      try {
        startJson = JSON.parse(startText);
      } catch {
        throw new Error(
          `Respuesta inesperada al iniciar el análisis (${startResponse.status}): ${startText.slice(0, 100)}`
        );
      }

      if (!startResponse.ok || !startJson.success || !startJson.jobId) {
        throw new Error(
          startJson.error || 'No se pudo iniciar el escaneo de la factura.'
        );
      }

      const jobId = startJson.jobId as string;
      const startedAt = Date.now();
      const MAX_POLL_MS = 78000;

      while (runId === activeRunIdRef.current) {
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        setProcessingStatus(`Analizando factura y renglones con IA... (${elapsedSec}s)`);

        if (Date.now() - startedAt > MAX_POLL_MS) {
          throw new Error(
            'El análisis tardó más de lo esperado (75s). Te sugerimos recortar la foto enfocando los renglones o usar "Ingresar Renglones Directamente".'
          );
        }

        await new Promise((r) => setTimeout(r, 1100));
        if (runId !== activeRunIdRef.current) return;

        const statusRes = await fetch(`/api/compras/parse-invoice/status/${encodeURIComponent(jobId)}`, {
          headers: buildPosAuthHeaders(),
        });
        const statusText = await statusRes.text();
        let statusJson: any = null;
        try {
          statusJson = JSON.parse(statusText);
        } catch {
          // Transient gateway hiccup during a single poll — keep polling briefly
          continue;
        }

        if (statusJson.status === 'processing') {
          continue;
        }

        if (statusJson.status === 'completed' && statusJson.data) {
          setProcessingStatus('¡Extracción completada con éxito!');
          setupParsedData(statusJson.data);
          return;
        }

        throw new Error(
          statusJson.error ||
            'No se pudo extraer la información de la factura. Comprueba que el documento sea legible.'
        );
      }
    } catch (err: any) {
      if (runId !== activeRunIdRef.current) return;
      console.error('Invoice parsing error:', err);
      if (err.name === 'AbortError') {
        setErrorMessage(
          'La subida del archivo tardó demasiado por conexión lenta. Intenta con una foto más liviana o usa "Ingresar Renglones Directamente".'
        );
      } else {
        setErrorMessage(
          err.message ||
            'Ocurrió un error al procesar la factura. Puedes probar con la Factura de Demostración o ingresar los renglones manualmente.'
        );
      }
    } finally {
      clearTimeout(startTimeoutId);
      if (runId === activeRunIdRef.current) {
        setIsProcessing(false);
        setProcessingStatus('');
      }
    }
  };

  // Load sample invoice data for instant demo
  const handleLoadSample = () => {
    setErrorMessage(null);
    setupParsedData(SAMPLE_INVOICE_DATA);
  };

  // Item modifications (keeps numeric fields strictly as finite numbers)
  const handleUpdateItemField = (index: number, field: keyof NormalizedParsedItem, val: any) => {
    setValidationError(null);
    setEditItems((prev) => {
      const updated = [...prev];
      const baseItem = updated[index];
      if (!baseItem) return prev;

      const current: NormalizedParsedItem = { ...baseItem };

      if (field === 'cantidad') {
        const qty = Math.max(0, toFiniteNumber(val, 0));
        current.cantidad = qty;
        current.subtotal = +(qty * toFiniteNumber(current.precio_unitario, 0)).toFixed(2);
      } else if (field === 'precio_unitario') {
        const price = Math.max(0, toFiniteNumber(val, 0));
        current.precio_unitario = price;
        current.subtotal = +(toFiniteNumber(current.cantidad, 0) * price).toFixed(2);
        if (!current.pvp_sugerido || current.pvp_sugerido <= 0) {
          current.pvp_sugerido = +(price * 1.3).toFixed(2);
        }
      } else if (field === 'pvp_sugerido') {
        current.pvp_sugerido = Math.max(0, toFiniteNumber(val, 0));
      } else {
        (current as any)[field] = val;
      }

      updated[index] = current;
      return updated;
    });
  };

  const handleToggleExento = (index: number) => {
    setEditItems((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, exento: !item.exento } : item))
    );
  };

  const handleRemoveItem = (index: number) => {
    setEditingCell(null);
    setValidationError(null);
    setEditItems((prev) => prev.filter((_, i) => i !== index));
  };

  const handleAddNewItemRow = () => {
    setValidationError(null);
    const usedCodes = new Set<string>([
      ...productos.map((p) => (p.codigo_barras || '').trim().toLowerCase()),
      ...editItems.map((i) => (i.codigo_barras || '').trim().toLowerCase()),
    ].filter(Boolean));
    const newItem: NormalizedParsedItem = {
      codigo_barras: generateUniqueSku(usedCodes, editItems.length),
      descripcion: 'Nuevo Producto Facturado',
      unidad_medida: 'UND',
      cantidad: 1,
      precio_unitario: 1.0,
      subtotal: 1.0,
      exento: false,
      pvp_sugerido: 1.3,
    };
    setEditItems((prev) => [...prev, newItem]);
  };

  // Calculations (strictly numeric)
  const calculatedSubtotalNeto = editItems.reduce((acc, i) => acc + toFiniteNumber(i.subtotal, 0), 0);
  const calculatedBaseImponible = editItems
    .filter((i) => !i.exento)
    .reduce((acc, i) => acc + toFiniteNumber(i.subtotal, 0), 0);
  const calculatedMontoExento = editItems
    .filter((i) => i.exento)
    .reduce((acc, i) => acc + toFiniteNumber(i.subtotal, 0), 0);
  const calculatedTotalIva = +(calculatedBaseImponible * 0.16).toFixed(2);
  const calculatedTotalFactura = +(calculatedBaseImponible + calculatedTotalIva + calculatedMontoExento).toFixed(2);

  const validateBeforeConfirm = (): string | null => {
    if (editItems.length === 0) {
      return 'Debes tener al menos un renglón válido en la factura antes de procesarla.';
    }
    for (let i = 0; i < editItems.length; i++) {
      const it = editItems[i];
      if (!it.descripcion || !it.descripcion.trim()) {
        return `El renglón #${i + 1} no tiene descripción. Escribe el nombre del producto para continuar.`;
      }
      if (!(toFiniteNumber(it.cantidad, 0) > 0)) {
        return `Revisa el renglón #${i + 1} ("${it.descripcion}"): la cantidad debe ser mayor a 0.`;
      }
      if (!(toFiniteNumber(it.precio_unitario, 0) > 0)) {
        return `Revisa el renglón #${i + 1} ("${it.descripcion}"): el costo unitario debe ser mayor a $0.00.`;
      }
    }
    return null;
  };

  // Prepare purchase data structure
  const prepareFinalPurchase = () => {
    let finalProvId: number;
    let finalProvNombre: string;

    if (selectedProveedorId === 'new') {
      const candidateNombre = newProveedorNombre.trim() || 'Proveedor Nuevo';
      const candidateRif = newProveedorRif.trim() || 'J-00000000-0';
      const existingMatch = findMatchingProveedor(proveedores, candidateNombre, candidateRif);

      if (existingMatch) {
        finalProvId = existingMatch.id;
        finalProvNombre = existingMatch.nombre;
      } else if (onAddProveedor) {
        const created = onAddProveedor({
          nombre: candidateNombre,
          rif: candidateRif,
          contacto: 'Contacto Factura',
          telefono: 'N/A',
          saldoPendiente: 0,
        });
        finalProvId = created ? created.id : Date.now();
        finalProvNombre = created ? created.nombre : candidateNombre;
      } else {
        finalProvId = Date.now();
        finalProvNombre = candidateNombre;
      }
    } else {
      finalProvId = selectedProveedorId;
      const found = proveedores.find((p) => p.id === selectedProveedorId);
      finalProvNombre = found ? found.nombre : 'Proveedor General';
    }

    const { detalles, newCatalogProducts } = prepareCatalogAndDetallesFromParsedItems(editItems, productos);
    const normalizedCondicion = normalizeCondicionPago(editCondicionPago, 'credito');
    const safeSucursalId = sucursales.some((s) => s.id === selectedSucursalId)
      ? selectedSucursalId
      : resolveDefaultSucursalId(sucursales, 3);

    const compraData: Omit<Compra, 'id'> = {
      proveedorId: finalProvId,
      proveedorNombre: finalProvNombre,
      sucursalId: safeSucursalId,
      numeroFactura: editNumeroFactura.trim() || `FAC-${Date.now().toString().slice(-6)}`,
      numeroControl: editNumeroControl.trim() || undefined,
      fecha: editFechaFactura || new Date().toISOString().split('T')[0],
      condicionPago: normalizedCondicion,
      diasCredito: normalizedCondicion === 'credito' ? Math.max(1, Math.round(toFiniteNumber(editDiasCredito, 7))) : undefined,
      fechaVencimiento: normalizedCondicion === 'credito' ? editFechaVencimiento : undefined,
      subtotalNeto: +calculatedSubtotalNeto.toFixed(2),
      baseImponible: +calculatedBaseImponible.toFixed(2),
      montoExento: +calculatedMontoExento.toFixed(2),
      montoIva: calculatedTotalIva,
      total: calculatedTotalFactura,
      estado: 'completada',
      usuarioNombre: currentUser?.nombre_completo || 'Administrador',
      detalles,
    };

    return { compraData, newCatalogProducts, detalles, finalProvId, finalProvNombre, safeSucursalId, normalizedCondicion };
  };

  // Transfer to manual purchase modal
  const handleTransferToManual = () => {
    const err = validateBeforeConfirm();
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);

    const { finalProvId, finalProvNombre, detalles, newCatalogProducts, safeSucursalId, normalizedCondicion } =
      prepareFinalPurchase();

    onApplyToManualCompra({
      proveedorId: finalProvId,
      proveedorNombre: finalProvNombre,
      sucursalId: safeSucursalId,
      numeroFactura: editNumeroFactura.trim() || `FAC-${Date.now().toString().slice(-6)}`,
      numeroControl: editNumeroControl.trim(),
      fechaFactura: editFechaFactura,
      fechaVencimiento: normalizedCondicion === 'credito' ? editFechaVencimiento : undefined,
      diasCredito: normalizedCondicion === 'credito' ? editDiasCredito : undefined,
      condicionPago: normalizedCondicion,
      items: detalles,
      newProducts: newCatalogProducts,
    });

    onClose();
  };

  // Direct registration into inventory
  const handleDirectRegister = () => {
    if (isSubmitting) return;
    const err = validateBeforeConfirm();
    if (err) {
      setValidationError(err);
      return;
    }

    setIsSubmitting(true);
    setValidationError(null);
    try {
      const { compraData, newCatalogProducts } = prepareFinalPurchase();
      onRegistrarCompraDirecta(compraData, newCatalogProducts);
      onClose();
    } catch (e: any) {
      console.error('Error registrando factura directamente:', e);
      setValidationError(e?.message || 'Ocurrió un error al registrar la factura. Revisa los datos e intenta nuevamente.');
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/85 backdrop-blur-sm animate-fade-in overflow-y-auto">
      <div className="bg-slate-900 border border-slate-700 w-full max-w-5xl rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[95vh] text-slate-100">
        {/* Header */}
        <div className="bg-slate-950 p-4 sm:p-5 border-b border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center text-slate-950 shadow-lg shadow-emerald-500/20">
              <Sparkles className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base sm:text-lg font-bold text-white">
                  Cargar Factura de Proveedor (Imagen / PDF con IA)
                </h3>
                <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                  Gemini AI Vision
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Extracción automática de proveedor, factura, códigos de barra, renglones, condición IVA (exento/gravado), costos y entrada directa a inventario.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-2 rounded-xl hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-6">
          {/* STEP 1: Upload Dropzone & Demo Button */}
          {!parsedData && (
            <div className="space-y-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center cursor-pointer transition-all ${
                  isDragging
                    ? 'border-emerald-400 bg-emerald-950/20 scale-[0.99]'
                    : 'border-slate-700 bg-slate-950/50 hover:border-slate-500 hover:bg-slate-950'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png, image/jpeg, image/webp, application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) {
                      handleFileChange(e.target.files[0]);
                    }
                  }}
                />

                <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-800/80 border border-slate-700 flex items-center justify-center text-emerald-400 mb-3 shadow-inner">
                  <UploadCloud className="w-7 h-7" />
                </div>

                <h4 className="text-sm sm:text-base font-bold text-white mb-1">
                  Arrastra aquí la foto o archivo PDF de la factura
                </h4>
                <p className="text-xs text-slate-400 max-w-md mx-auto mb-3">
                  Soporta fotos nítidas con el celular, escaneos o facturas electrónicas en formato{' '}
                  <span className="text-emerald-400 font-mono font-semibold">PNG, JPG, WEBP o PDF</span>.
                </p>

                {selectedFile ? (
                  <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-800 text-emerald-400 text-xs border border-emerald-500/30">
                    <FileText className="w-4 h-4" />
                    <span className="font-semibold">{selectedFile.name}</span>
                    <span className="text-slate-400 font-mono text-[11px]">
                      ({(selectedFile.size / 1024).toFixed(1)} KB)
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-emerald-400 font-medium hover:underline inline-block">
                    O haz clic aquí para seleccionar el archivo desde tu computadora o teléfono
                  </span>
                )}
              </div>

              {/* Image Thumbnail Preview if image was picked */}
              {filePreview && (
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 flex items-center gap-4">
                  <img
                    src={filePreview}
                    alt="Vista previa factura"
                    className="w-20 h-20 object-cover rounded-lg border border-slate-700 shadow"
                  />
                  <div className="text-xs">
                    <div className="text-white font-bold">{selectedFile?.name}</div>
                    <div className="text-slate-400 text-[11px] mt-0.5">Listo para ser escaneado con visión artificial.</div>
                  </div>
                </div>
              )}

              {/* Action Buttons: Process AI vs Demo */}
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleLoadSample}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 flex items-center justify-center gap-2 cursor-pointer transition-colors"
                >
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  <span>Probar con Factura de Demostración</span>
                </button>

                <button
                  type="button"
                  disabled={!selectedFile || isProcessing}
                  onClick={handleProcessInvoice}
                  className={`w-full sm:w-auto px-6 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-lg transition-all ${
                    !selectedFile || isProcessing
                      ? 'bg-slate-800 text-slate-500 cursor-not-allowed border border-slate-700'
                      : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-emerald-500/20 cursor-pointer'
                  }`}
                >
                  {isProcessing ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>{processingStatus || 'Procesando con IA...'}</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      <span>⚡ Procesar Factura y Extraer Datos</span>
                    </>
                  )}
                </button>
              </div>

              {/* Error Notification */}
              {errorMessage && (
                <div className="bg-rose-950/50 border border-rose-800/80 rounded-2xl p-4 sm:p-5 text-xs text-rose-200 flex items-start gap-3.5 shadow-xl shadow-rose-950/20">
                  <div className="w-8 h-8 rounded-xl bg-rose-500/20 border border-rose-500/30 flex items-center justify-center shrink-0 mt-0.5 text-rose-400">
                    <AlertTriangle className="w-4 h-4" />
                  </div>
                  <div className="space-y-3 w-full">
                    <div>
                      <h5 className="font-bold text-rose-100 text-sm">No se pudo procesar la factura con IA</h5>
                      <p className="text-slate-300 text-xs mt-1 leading-relaxed">{errorMessage}</p>
                    </div>

                    <div className="pt-1 flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={handleStartManualFromPhoto}
                        className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-2 shadow-lg shadow-emerald-500/20 cursor-pointer transition-all"
                      >
                        <FileText className="w-4 h-4" />
                        <span>✍️ Ingresar Renglones Directamente (Viendo tu Foto)</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleProcessInvoice}
                        disabled={isProcessing}
                        className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold text-xs flex items-center gap-1.5 border border-slate-700 cursor-pointer transition-all"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>🔄 Reintentar Escaneo con IA</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleLoadSample}
                        className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium text-xs flex items-center gap-1.5 border border-slate-700 cursor-pointer transition-all"
                      >
                        <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                        <span>Factura de Demostración</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 2: Extraction Results & Verification View */}
          {parsedData && (
            <div className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-800">
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                  <div>
                    <span className="text-sm font-bold text-white block">
                      Datos de la Factura y Renglones — Verifica y Confirma
                    </span>
                    <span className="text-[11px] text-slate-400">
                      Revisa los montos, códigos de barra y condiciones de pago antes de ingresar a inventario.
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {filePreview && (
                    <button
                      type="button"
                      onClick={() => setShowPhotoPreviewInReview(!showPhotoPreviewInReview)}
                      className={`text-xs px-3 py-1.5 rounded-xl border flex items-center gap-1.5 transition-colors cursor-pointer ${
                        showPhotoPreviewInReview
                          ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:text-white'
                      }`}
                    >
                      <FileText className="w-3.5 h-3.5" />
                      <span>{showPhotoPreviewInReview ? '👁️ Ocultar Foto' : '👁️ Ver Foto de la Factura'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setParsedData(null);
                      setSelectedFile(null);
                      setFilePreview(null);
                    }}
                    className="text-xs text-slate-400 hover:text-white underline cursor-pointer px-2 py-1"
                  >
                    Cargar otra factura
                  </button>
                </div>
              </div>

              {/* Collapsible Photo Viewer in Step 2 */}
              {filePreview && showPhotoPreviewInReview && (
                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 flex flex-col md:flex-row items-center gap-4">
                  <div className="relative group shrink-0">
                    <img
                      src={filePreview}
                      alt="Factura original cargada"
                      className="max-h-52 w-auto object-contain rounded-xl border border-slate-700 shadow-md bg-black/40"
                    />
                  </div>
                  <div className="text-xs space-y-1.5 text-slate-300">
                    <div className="font-bold text-white flex items-center gap-1.5">
                      <FileText className="w-4 h-4 text-emerald-400" />
                      <span>Documento de Apoyo Visual: {selectedFile?.name || 'Factura subida'}</span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Puedes consultar visualmente el comprobante original de la izquierda para contrastar renglones, precios o descripciones con la tabla editable a continuación.
                    </p>
                  </div>
                </div>
              )}

              {/* Invoice Metadata Grid */}
              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 grid grid-cols-1 sm:grid-cols-12 gap-3 text-xs">
                {/* Supplier Selection or Creation */}
                <div className="sm:col-span-4">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Proveedor Factura:
                  </label>
                  <select
                    value={selectedProveedorId}
                    onChange={(e) => {
                      const val = e.target.value === 'new' ? 'new' : Number(e.target.value);
                      setSelectedProveedorId(val);
                    }}
                    className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="new">✨ + Crear Nuevo: "{newProveedorNombre || parsedData.proveedorNombre}"</option>
                    {proveedores.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.nombre} ({p.rif})
                      </option>
                    ))}
                  </select>
                </div>

                {selectedProveedorId === 'new' ? (
                  <>
                    <div className="sm:col-span-3">
                      <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                        Razón Social Proveedor:
                      </label>
                      <input
                        type="text"
                        value={newProveedorNombre}
                        onChange={(e) => setNewProveedorNombre(e.target.value)}
                        placeholder="Nombre empresa"
                        className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl font-bold"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                        RIF / Doc Fiscal:
                      </label>
                      <input
                        type="text"
                        value={newProveedorRif}
                        onChange={(e) => setNewProveedorRif(e.target.value)}
                        placeholder="J-12345678-0"
                        className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl font-mono"
                      />
                    </div>
                  </>
                ) : (
                  <div className="sm:col-span-5 flex items-center text-slate-400 text-xs px-2 pt-5">
                    Proveedor existente mapeado en el catálogo del sistema.
                  </div>
                )}

                {/* Sucursal Destino */}
                <div className="sm:col-span-3">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Sucursal Destino (Inventario):
                  </label>
                  <select
                    value={selectedSucursalId}
                    onChange={(e) => setSelectedSucursalId(Number(e.target.value))}
                    className="w-full bg-slate-900 border border-emerald-500/50 text-emerald-400 font-bold text-xs px-3 py-2 rounded-xl focus:outline-none"
                  >
                    {sucursales.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.nombre} ({s.tipo === 'oficina' ? 'Almacén' : 'Tienda'})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Invoice Numbers & Dates */}
                <div className="sm:col-span-3">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Nº de Factura:
                  </label>
                  <input
                    type="text"
                    value={editNumeroFactura}
                    onChange={(e) => setEditNumeroFactura(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl font-mono font-bold"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Nº de Control (Fiscal):
                  </label>
                  <input
                    type="text"
                    value={editNumeroControl}
                    placeholder="00-001234"
                    onChange={(e) => setEditNumeroControl(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl font-mono"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Fecha de Emisión:
                  </label>
                  <input
                    type="date"
                    value={editFechaFactura}
                    onChange={(e) => handleFechaFacturaChange(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-2.5 py-2 rounded-xl font-mono"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                    Condición de Pago:
                  </label>
                  <select
                    value={editCondicionPago}
                    onChange={(e) => setEditCondicionPago(e.target.value as any)}
                    className="w-full bg-slate-900 border border-slate-700 text-white text-xs px-3 py-2 rounded-xl"
                  >
                    <option value="credito">Crédito (Cuentas por Pagar)</option>
                    <option value="contado">Contado</option>
                  </select>
                </div>

                {editCondicionPago === 'credito' && (
                  <div className="sm:col-span-12 bg-indigo-950/40 border border-indigo-500/40 rounded-xl p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-indigo-300">
                          Plazo de Crédito del Proveedor:
                        </span>
                        <div className="flex items-center gap-1">
                          {[7, 14, 15, 21, 30].map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => handleSetDiasCredito(d)}
                              className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                                editDiasCredito === d
                                  ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-500/50 ring-1 ring-white/20'
                                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white'
                              }`}
                            >
                              {d}d
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <div className="flex items-center gap-1.5">
                          <label className="text-[11px] font-medium text-slate-400">Días:</label>
                          <input
                            type="number"
                            min="1"
                            max="365"
                            value={editDiasCredito}
                            onChange={(e) => handleSetDiasCredito(parseInt(e.target.value) || 1)}
                            className="w-16 bg-slate-900 border border-indigo-500/50 text-indigo-200 text-xs px-2 py-1 rounded-lg text-center font-bold"
                          />
                        </div>

                        <div className="flex items-center gap-1.5">
                          <label className="text-[11px] font-medium text-slate-400">Vencimiento:</label>
                          <input
                            type="date"
                            value={editFechaVencimiento}
                            onChange={(e) => handleFechaVencimientoChange(e.target.value)}
                            className="bg-slate-900 border border-indigo-500/50 text-indigo-200 text-xs px-2 py-1 rounded-lg font-mono font-bold"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-indigo-300/90 pt-1 border-t border-indigo-900/50">
                      <span>
                        ℹ️ Detectado por IA o ajustado: Factura del <strong>{editFechaFactura}</strong> vencerá el <strong>{editFechaVencimiento}</strong>.
                      </span>
                      <span className="font-semibold text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-500/30">
                        {editDiasCredito} días de crédito
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Items Table */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold text-white flex items-center gap-2">
                    <Barcode className="w-4 h-4 text-emerald-400" />
                    <span>Renglones Facturados ({editItems.length} artículos detectados)</span>
                  </h4>
                  <button
                    type="button"
                    onClick={handleAddNewItemRow}
                    className="text-[11px] bg-slate-800 hover:bg-slate-700 text-emerald-400 px-2.5 py-1 rounded-lg border border-slate-700 flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>+ Añadir Renglón</span>
                  </button>
                </div>

                {/* Active Row Wholesale Pack Converter */}
                {convertItemIndex !== null && editItems[convertItemIndex] && (
                  <div className="bg-slate-900 border border-amber-500/40 rounded-xl p-3 space-y-2">
                    <div className="flex items-center justify-between text-xs text-amber-300 font-bold">
                      <span className="flex items-center gap-1.5">
                        <Package className="w-4 h-4 text-amber-400" />
                        <span>Desglosar Bulto/Caja a Unidades: "{editItems[convertItemIndex].descripcion}"</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setConvertItemIndex(null)}
                        className="text-slate-400 hover:text-white text-xs cursor-pointer"
                      >
                        ✕ Cancelar
                      </button>
                    </div>
                    <WholesalePackConverter
                      tasaCambio={tasaCambio}
                      initialMargenPct={15}
                      showStockFields={true}
                      onApply={(res) => {
                        const item = editItems[convertItemIndex];
                        const updated = [...editItems];
                        updated[convertItemIndex] = {
                          ...item,
                          precio_unitario: res.costoUnitario,
                          pvp_sugerido: res.precioVenta,
                          cantidad: res.totalUnidades,
                          subtotal: +(res.costoUnitario * res.totalUnidades).toFixed(2),
                          unidad_medida: res.tipoEmpaque === 'Saco' || res.tipoEmpaque === 'Bulto' ? 'KG' : item.unidad_medida,
                          descripcion: item.descripcion.includes('(')
                            ? item.descripcion
                            : `${item.descripcion} (${res.tipoEmpaque} x ${res.unidadesPorEmpaque})`,
                        };
                        setEditItems(updated);
                        setConvertItemIndex(null);
                      }}
                    />
                  </div>
                )}

                <div className="overflow-x-auto border border-slate-800 rounded-xl bg-slate-950/60">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400 bg-slate-950 font-medium">
                        <th className="py-2.5 px-3">Cód. Barras / SKU</th>
                        <th className="py-2.5 px-3">Descripción / Producto</th>
                        <th className="py-2.5 px-2 text-center">Unidad</th>
                        <th className="py-2.5 px-2 text-center">Cant.</th>
                        <th className="py-2.5 px-3 text-right">Costo Unit $</th>
                        <th className="py-2.5 px-3 text-right">PVP Sugerido $</th>
                        <th className="py-2.5 px-3 text-center">Condición IVA</th>
                        <th className="py-2.5 px-3 text-right">Subtotal $</th>
                        <th className="py-2.5 px-2 text-center"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {editItems.map((item, idx) => {
                        const existingProd = productos.find(
                          (p) =>
                            (item.codigo_barras && p.codigo_barras === item.codigo_barras) ||
                            p.nombre.toLowerCase() === item.descripcion.toLowerCase()
                        );

                        return (
                          <tr key={idx} className="hover:bg-slate-800/30 transition-colors">
                            {/* Barcode */}
                            <td className="py-2 px-3">
                              <input
                                type="text"
                                value={item.codigo_barras || ''}
                                onChange={(e) => handleUpdateItemField(idx, 'codigo_barras', e.target.value)}
                                placeholder="Cód. Barras"
                                className="w-28 bg-slate-900 border border-slate-700 text-emerald-400 font-mono text-xs px-2 py-1 rounded focus:border-emerald-500 focus:outline-none"
                              />
                            </td>

                            {/* Description */}
                            <td className="py-2 px-3">
                              <input
                                type="text"
                                value={item.descripcion}
                                onChange={(e) => handleUpdateItemField(idx, 'descripcion', e.target.value)}
                                className="w-full min-w-[180px] bg-slate-900 border border-slate-700 text-white text-xs px-2 py-1 rounded focus:border-emerald-500 focus:outline-none"
                              />
                              <div className="mt-1 flex items-center gap-1.5">
                                {existingProd ? (
                                  <span className="text-[10px] text-sky-400 flex items-center gap-1">
                                    <Check className="w-3 h-3" /> Catálogo existente (Actualizará stock)
                                  </span>
                                ) : (
                                  <span className="text-[10px] text-emerald-400 flex items-center gap-1">
                                    <Sparkles className="w-3 h-3" /> Se creará nuevo producto en catálogo
                                  </span>
                                )}
                              </div>
                            </td>

                            {/* Unit */}
                            <td className="py-2 px-2 text-center">
                              <select
                                value={item.unidad_medida || 'UND'}
                                onChange={(e) => handleUpdateItemField(idx, 'unidad_medida', e.target.value)}
                                className="bg-slate-900 border border-slate-700 text-slate-200 text-xs px-1.5 py-1 rounded"
                              >
                                <option value="UND">UND</option>
                                <option value="KG">KG</option>
                                <option value="L">L</option>
                                <option value="PQ">PQ</option>
                              </select>
                            </td>

                            {/* Quantity */}
                            <td className="py-2 px-2 text-center">
                              <input
                                type="number"
                                step="any"
                                min="0.001"
                                value={
                                  editingCell?.idx === idx && editingCell.field === 'cantidad'
                                    ? editingCell.raw
                                    : String(item.cantidad)
                                }
                                onFocus={() =>
                                  setEditingCell({ idx, field: 'cantidad', raw: String(item.cantidad) })
                                }
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  setEditingCell({ idx, field: 'cantidad', raw });
                                  handleUpdateItemField(idx, 'cantidad', raw);
                                }}
                                onBlur={() => setEditingCell(null)}
                                className="w-16 bg-slate-900 border border-slate-700 text-white font-mono text-xs px-2 py-1 rounded text-center focus:border-emerald-500 focus:outline-none"
                              />
                            </td>

                            {/* Unit Cost */}
                            <td className="py-2 px-3 text-right">
                              <input
                                type="number"
                                step="any"
                                min="0.0001"
                                value={
                                  editingCell?.idx === idx && editingCell.field === 'precio_unitario'
                                    ? editingCell.raw
                                    : String(item.precio_unitario)
                                }
                                onFocus={() =>
                                  setEditingCell({
                                    idx,
                                    field: 'precio_unitario',
                                    raw: String(item.precio_unitario),
                                  })
                                }
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  setEditingCell({ idx, field: 'precio_unitario', raw });
                                  handleUpdateItemField(idx, 'precio_unitario', raw);
                                }}
                                onBlur={() => setEditingCell(null)}
                                className="w-20 bg-slate-900 border border-slate-700 text-white font-mono text-xs px-2 py-1 rounded text-right focus:border-emerald-500 focus:outline-none"
                              />
                            </td>

                            {/* PVP Sugerido */}
                            <td className="py-2 px-3 text-right">
                              <input
                                type="number"
                                step="any"
                                min="0.01"
                                value={
                                  editingCell?.idx === idx && editingCell.field === 'pvp_sugerido'
                                    ? editingCell.raw
                                    : item.pvp_sugerido
                                    ? String(item.pvp_sugerido)
                                    : ''
                                }
                                onFocus={() =>
                                  setEditingCell({
                                    idx,
                                    field: 'pvp_sugerido',
                                    raw: item.pvp_sugerido ? String(item.pvp_sugerido) : '',
                                  })
                                }
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  setEditingCell({ idx, field: 'pvp_sugerido', raw });
                                  handleUpdateItemField(idx, 'pvp_sugerido', raw);
                                }}
                                onBlur={() => setEditingCell(null)}
                                className="w-20 bg-slate-900 border border-emerald-500/40 text-emerald-400 font-mono text-xs px-2 py-1 rounded text-right focus:border-emerald-500 focus:outline-none"
                              />
                            </td>

                            {/* Exento / Gravado Badge Toggle */}
                            <td className="py-2 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => handleToggleExento(idx)}
                                className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer ${
                                  item.exento
                                    ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 hover:bg-amber-500/30'
                                    : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/30'
                                }`}
                                title="Haz clic para alternar entre Exento e IVA 16%"
                              >
                                {item.exento ? 'EXENTO (0%)' : 'GRAVADO (16%)'}
                              </button>
                            </td>

                            {/* Subtotal */}
                            <td className="py-2 px-3 text-right font-mono font-bold text-white">
                              ${item.subtotal.toFixed(2)}
                            </td>

                            {/* Actions */}
                            <td className="py-2 px-2 text-center">
                              <div className="flex items-center justify-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => setConvertItemIndex(convertItemIndex === idx ? null : idx)}
                                  className={`p-1 rounded transition-colors cursor-pointer ${
                                    convertItemIndex === idx
                                      ? 'bg-amber-500 text-slate-950 font-bold'
                                      : 'text-amber-400 hover:text-amber-300 hover:bg-slate-800'
                                  }`}
                                  title="Desglosar bulto o empaque a unidades individuales con margen de ganancia"
                                >
                                  <Package className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveItem(idx)}
                                  className="text-slate-500 hover:text-rose-400 p-1 rounded transition-colors cursor-pointer"
                                  title="Eliminar renglón"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Financial Totals Breakdown Card */}
              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs w-full sm:w-auto">
                  <div>
                    <span className="text-slate-400 block text-[11px]">Subtotal Neto</span>
                    <span className="font-mono font-bold text-white text-sm">
                      ${calculatedSubtotalNeto.toFixed(2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[11px]">Monto Exento</span>
                    <span className="font-mono font-bold text-amber-300 text-sm">
                      ${calculatedMontoExento.toFixed(2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[11px]">Base Imponible (16%)</span>
                    <span className="font-mono font-bold text-slate-200 text-sm">
                      ${calculatedBaseImponible.toFixed(2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[11px]">Total IVA (16%)</span>
                    <span className="font-mono font-bold text-emerald-400 text-sm">
                      ${calculatedTotalIva.toFixed(2)}
                    </span>
                  </div>
                </div>

                <div className="bg-slate-900 border border-slate-700 px-5 py-3 rounded-xl text-right w-full sm:w-auto">
                  <span className="text-[11px] text-slate-400 block">TOTAL FACTURA A PAGAR</span>
                  <div className="text-xl font-bold font-mono text-emerald-400">
                    {formatUSD(calculatedTotalFactura)}
                  </div>
                  <div className="text-xs font-mono text-slate-300">
                    {formatBs(calculatedTotalFactura, tasaCambio)}
                  </div>
                </div>
              </div>

              {/* Validation Banner */}
              {validationError && (
                <div className="bg-rose-950/70 border border-rose-500/50 rounded-xl p-3 text-xs text-rose-200 flex items-center gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{validationError}</span>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex flex-col sm:flex-row items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleTransferToManual}
                  disabled={isSubmitting}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-semibold border border-slate-700 flex items-center justify-center gap-2 cursor-pointer transition-colors"
                >
                  <FileText className="w-4 h-4 text-sky-400" />
                  <span>Transferir a Carga Manual (Revisar en Formulario)</span>
                </button>

                <button
                  type="button"
                  onClick={handleDirectRegister}
                  disabled={isSubmitting}
                  className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 cursor-pointer transition-all"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>{isSubmitting ? 'Procesando...' : '✓ Procesar Factura e Ingresar a Inventario'}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
