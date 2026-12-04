import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createHmac, randomUUID } from 'node:crypto';

const TO_EMAIL = 'hola@gaos.es';
const DEFAULT_FROM = 'onboarding@resend.dev';

// Cada consulta se envía también, firmada, al Admin de GAO'S (gaosreforma.es): ficha de cliente,
// tarea «Llamar» y aviso por Telegram. El correo sigue siendo el respaldo. Sin LEADS_WEBHOOK_SECRET no cambia nada.
const ADMIN_LEADS_URL = 'https://www.gaosreforma.es/api/webhooks?canal=formulario';

async function sendToAdmin(lead: Record<string, unknown>): Promise<boolean> {
  const secret = process.env.LEADS_WEBHOOK_SECRET;
  if (!secret) return false;
  try {
    const payload = JSON.stringify(lead);
    const ts = String(Math.floor(Date.now() / 1000));
    const firma = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
    const r = await fetch(ADMIN_LEADS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gaos-Timestamp': ts, 'X-Gaos-Firma': `sha256=${firma}` },
      body: payload,
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) console.error('El Admin respondió', r.status);
    return r.ok;
  } catch {
    console.error('No se pudo contactar con el Admin.');
    return false;
  }
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido.' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const nombre = typeof body.nombre === 'string' ? body.nombre.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const descripcion = typeof body.descripcion === 'string' ? body.descripcion.trim() : '';
  const gotcha = typeof body._gotcha === 'string' ? body._gotcha.trim() : '';

  if (gotcha) {
    res.status(200).json({ ok: true });
    return;
  }

  if (!nombre || !email || !descripcion) {
    res.status(400).json({ error: 'Faltan campos obligatorios.' });
    return;
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    res.status(400).json({ error: 'El email no es válido.' });
    return;
  }

  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) {
    console.error('Falta la variable de entorno RESEND_API_KEY en Vercel.');
    res.status(500).json({ error: 'Error de configuración del servidor. Contacta al administrador.' });
    return;
  }

  const fromEmail = process.env.RESEND_FROM_EMAIL || DEFAULT_FROM;

  // en paralelo con el correo: no retrasa al visitante
  const adminPromise = sendToAdmin({
    id: randomUUID(),
    marca: 'gaos',
    nombre,
    email,
    mensaje: descripcion,
    origen: '/contacto',
    atribucion: { referrer: typeof req.headers.referer === 'string' ? req.headers.referer : undefined },
  });

  try {
    const resendResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `Web GAO'S <${fromEmail}>`,
        to: [TO_EMAIL],
        reply_to: email,
        subject: `Nueva consulta de ${nombre} — gaos.es`,
        text: `Nombre: ${nombre}\nEmail: ${email}\n\nMensaje:\n${descripcion}`,
        html: `
          <h2>Nueva consulta desde gaos.es/contacto</h2>
          <p><strong>Nombre:</strong> ${escapeHtml(nombre)}</p>
          <p><strong>Email:</strong> ${escapeHtml(email)}</p>
          <p><strong>Mensaje:</strong></p>
          <p>${escapeHtml(descripcion).replace(/\n/g, '<br/>')}</p>
        `,
      }),
    });

    const guardadoEnAdmin = await adminPromise;

    if (!resendResponse.ok) {
      const errorBody = await resendResponse.text();
      console.error('Error de Resend:', resendResponse.status, errorBody);
      // la consulta ya está en el Admin: el visitante ve el éxito
      if (guardadoEnAdmin) {
        res.status(200).json({ ok: true });
        return;
      }
      res.status(502).json({ error: 'No se pudo enviar el mensaje. Inténtalo de nuevo en unos minutos.' });
      return;
    }

    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Error al llamar a Resend:', err);
    if (await adminPromise) {
      res.status(200).json({ ok: true });
      return;
    }
    res.status(500).json({ error: 'Error inesperado al enviar el mensaje.' });
  }
}
