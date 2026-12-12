require('dotenv').config();
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');

const app = express();
app.use(express.json());

// Sirve los archivos estáticos de la carpeta /public (incluyendo public/index.html en "/")
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

// Ruta explícita hacia public/index.html
app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Almacenes en memoria para la demo
const ordenes = new Map();
const transaccionesProcesadas = new Set();
const colaJukebox = [];

// Ruta de verificación de estado de la API
app.get('/api/status', (req, res) => {
  res.json({
    proyecto: 'Jukebox Social',
    estado: 'Servidor activo y listo para QR CoDi con pey'
  });
});

// 1. Crea un QR CoDi en pey y genera la imagen QR a partir de qrString
app.post('/api/cobros/jukebox', async (req, res) => {
  try {
    const {
      cancionId = 'track_01',
      estiloId = null,
      titulo = 'Pista de prueba',
      alias = 'Anónimo',
      monto = 1,
      expiration = 0
    } = req.body;

    // Evita generar un nuevo cobro si la canción ya está en la cola activa
    const yaEnCola = colaJukebox.some(
      (item) =>
        item.cancionId === cancionId ||
        item.titulo.trim().toLowerCase() === String(titulo).trim().toLowerCase()
    );
    if (yaEnCola) {
      return res.status(409).json({
        error: `La canción "${titulo}" ya está en la cola activa. Elige otra pista.`
      });
    }

    // numRef numérico de hasta 7 dígitos (enviado como string para coincidir con el webhook)
    const numRef = String(Math.floor(100000 + Math.random() * 9000000));
    const ordenId = `ord_${numRef}`;
    const concept = `Jukebox: ${titulo}`.slice(0, 40);

    console.log('Enviando a pey con numRef:', numRef);

    const peyResponse = await fetch('https://api.pey.mx/codi/qr', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${process.env.PEY_API_KEY}`
      },
      body: JSON.stringify({
        amount: Number(monto),
        concept,
        expiration: Number(expiration),
        numRef
      })
    });

    const dataPey = await peyResponse.json();

    if (!peyResponse.ok) {
      return res.status(peyResponse.status).json({
        error: 'No se pudo generar el QR CoDi en pey',
        detalle: dataPey
      });
    }

    // Genera imagen QR escaneable a partir de qrString (si viene en la respuesta)
    let qrDataUrl = null;
    if (dataPey.qrString) {
      qrDataUrl = await QRCode.toDataURL(dataPey.qrString, {
        errorCorrectionLevel: 'M',
        scale: 10,
        margin: 4,
        color: {
          dark: '#000000',
          light: '#ffffff'
        }
      });
    }

    const orden = {
      ordenId,
      numRef,
      cancionId,
      estiloId: estiloId || cancionId,
      titulo,
      alias,
      monto: Number(monto),
      estado: 'PENDIENTE',
      codiQrId: dataPey.codiQrId || null,
      qrString: dataPey.qrString || null,
      qrDataUrl,
      pagosRecibidos: [],
      peyResponse: dataPey
    };

    ordenes.set(numRef, orden);

    return res.status(201).json({
      ordenId,
      numRef,
      cancionId,
      estiloId: orden.estiloId,
      titulo,
      alias,
      monto: orden.monto,
      estado: orden.estado,
      codiQrId: orden.codiQrId,
      qrString: orden.qrString,
      qrDataUrl,
      cobro: dataPey
    });
  } catch (err) {
    console.error('Error al crear QR CoDi:', err);
    return res.status(500).json({ error: 'Error interno al crear el QR CoDi' });
  }
});

// 2. Webhook para recibir pagos de QR CoDi (codi.qr.payment_received)
app.post('/api/webhooks/pey', (req, res) => {
  const evento = req.body;
  console.log('Webhook recibido de pey:', JSON.stringify(evento));

  // Solo procesamos eventos de pago de QR CoDi
  if (evento.type && evento.type !== 'codi.qr.payment_received') {
    return res.status(200).json({ ok: true, ignorado: true, reason: 'Tipo de evento distinto' });
  }

  const txId = evento.transactionId;

  // Idempotencia por transactionId único: evita cumplir dos veces el mismo pago
  if (txId && transaccionesProcesadas.has(txId)) {
    console.log('Pago duplicado ignorado (transactionId ya procesado):', txId);
    return res.status(200).json({ ok: true, duplicado: true, transactionId: txId });
  }

  if (txId) {
    transaccionesProcesadas.add(txId);
  }

  const refKey = String(evento.numRef || '');
  const orden = ordenes.get(refKey);

  if (orden) {
    orden.estado = 'PAGADO';
    orden.pagosRecibidos.push({
      transactionId: txId || null,
      amount: evento.amount,
      codiQrId: evento.codiQrId || orden.codiQrId,
      datePaid: evento.datePaid || Math.floor(Date.now() / 1000)
    });

    // Verifica que la canción no esté repetida en la cola activa
    const yaEnCola = colaJukebox.some(
      (item) =>
        item.cancionId === orden.cancionId ||
        item.titulo.trim().toLowerCase() === orden.titulo.trim().toLowerCase()
    );

    if (yaEnCola) {
      orden.observacion = 'Canción ya estaba en cola; no se duplicó';
      console.log(`Pago (${txId}) confirmado para ${orden.ordenId}, pero "${orden.titulo}" ya estaba en cola.`);
    } else {
      colaJukebox.push({
        transactionId: txId || null,
        ordenId: orden.ordenId,
        numRef: orden.numRef,
        cancionId: orden.cancionId,
        estiloId: orden.estiloId || orden.cancionId,
        titulo: orden.titulo,
        alias: orden.alias,
        monto: evento.amount ?? orden.monto,
        agregadaEn: Date.now()
      });
      console.log(`Pago confirmado (${txId}) para orden ${orden.ordenId} -> encolada "${orden.titulo}"`);
    }

    ordenes.set(refKey, orden);
  } else {
    console.log('Pago recibido con numRef sin orden previa en memoria:', refKey);
  }

  return res.status(200).json({ ok: true, transactionId: txId || null });
});

// 3. Consulta el estado de una orden por numRef u ordenId
app.get('/api/ordenes/:id', (req, res) => {
  const key = String(req.params.id).replace(/^ord_/, '');
  const orden = ordenes.get(key);
  if (!orden) {
    return res.status(404).json({ error: 'Orden no encontrada' });
  }
  return res.json(orden);
});

// 4. Consulta la cola confirmada de Jukebox Social
app.get('/api/cola', (req, res) => {
  return res.json({ total: colaJukebox.length, cola: colaJukebox });
});

// 5. Avanzar a la siguiente canción en cola (libera la pista actual para volver a pedirse)
app.post('/api/cola/siguiente', (req, res) => {
  const terminada = colaJukebox.shift() || null;
  return res.json({
    ok: true,
    terminada,
    restantes: colaJukebox.length,
    cola: colaJukebox
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor Jukebox Social escuchando en http://localhost:${PORT}`);
});