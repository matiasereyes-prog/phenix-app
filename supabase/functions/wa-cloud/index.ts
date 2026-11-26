import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Canal oficial: WhatsApp Business Cloud API (Meta).
//  GET                      -> verificación del webhook (hub.verify_token)
//  POST con x-hub-signature -> eventos de Meta (mensajes entrantes y estados de entrega), firmados con WA_APP_SECRET
//  POST con x-bot-key       -> { accion: 'enviar' } procesa el próximo trabajo de la cola (lo llama un cron)
//                              { accion: 'prueba', numero, paso? } envía la plantilla del paso 1, 2 o 3 a un número
//                              { accion: 'gestion', numero } envía la plantilla contacto_gestion (mensajes manuales)
//                              { accion: 'hello', numero } envía la plantilla hello_world
//                              { accion: 'plantillas' } lista plantillas y su estado
//                              { accion: 'info' } diagnóstico: número configurado y números de la cuenta
// Secretos: WA_TOKEN, WA_PHONE_ID, WA_APP_SECRET, WA_VERIFY_TOKEN (+ WA_WABA_ID opcional).
// Las plantillas y el idioma están fijos en el código para evitar que un secreto viejo los pise.
// La lógica de resultados y mensajes entrantes se reutiliza llamando a la función wa-bot.
//
// Mensaje manual con la ventana de 24 h cerrada: se envía la plantilla contacto_gestion y el texto
// del asesor queda 'retenido' en la cola; sale solo cuando el cliente responde (se abre la ventana).
// Si ya hay un mensaje retenido para ese contacto, no se vuelve a enviar la plantilla.
// Si el cliente no responde en 3 días, el mensaje retenido se cancela.
// Notas de voz entrantes: se descargan de Meta y se guardan en el bucket privado wa-media
// (wa_mensajes.media_path); el CRM las reproduce con un enlace firmado temporal.
// Mensajes entrantes: se pasan a wa-bot el nombre del perfil de WhatsApp y, si el cliente llegó desde
// un anuncio de Meta (clic a WhatsApp), los datos del anuncio (referral). wa-bot crea el lead si el número es nuevo.

const GRAPH = 'https://graph.facebook.com/v21.0'
// Una plantilla por recordatorio (0 enviados -> 1ª, 1 -> 2ª, 2 o más -> última).
const PLANTILLAS = ['completar_datos_leasing', 'seguimiento_leasing', 'ultimo_aviso_leasing']
const PLANTILLA_MANUAL = 'contacto_gestion' // solo lleva el nombre, sin botón ni enlace
const IDIOMA = 'es_AR'
const WABA_DEFECTO = '1587063202678187'
const RETENIDO_DIAS = 3
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
const enc = new TextEncoder()

async function firmaOk(raw: string, header: string, secret: string): Promise<boolean> {
  if (!header.startsWith('sha256=')) return false
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(raw))
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
  const a = header.slice(7)
  if (a.length !== hex.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ hex.charCodeAt(i)
  return d === 0
}

const key = (t: unknown): string | null => {
  const d = String(t ?? '').replace(/\D/g, '')
  return d.length >= 8 ? d.slice(-10) : null
}

// Datos del anuncio de Meta que trae un mensaje de "clic a WhatsApp" (solo lo que sirve para atribuir)
const datosAnuncio = (r: any) => {
  if (!r || typeof r !== 'object') return null
  const s = (v: unknown, n: number) => (v == null || v === '' ? null : String(v).slice(0, n))
  return {
    source_type: s(r.source_type, 40), source_id: s(r.source_id, 80), source_url: s(r.source_url, 300),
    headline: s(r.headline, 200), body: s(r.body, 300), ctwa_clid: s(r.ctwa_clid, 300),
  }
}

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url)

    if (req.method === 'GET') {
      const vt = Deno.env.get('WA_VERIFY_TOKEN')
      const ok = !!vt && url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === vt
      return ok ? new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 }) : new Response('Forbidden', { status: 403 })
    }
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405)

    const raw = await req.text()
    const supaUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const admin = createClient(supaUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const { data: cfg } = await admin.from('wa_config').select('*').eq('id', 1).maybeSingle()
    if (!cfg) return json({ error: 'Sin configuración' }, 500)

    const llamarBot = (cuerpo: Record<string, unknown>) =>
      fetch(`${supaUrl}/functions/v1/wa-bot`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-key': cfg.bot_key }, body: JSON.stringify(cuerpo) })

    // Descarga una nota de voz de Meta y la guarda en el bucket privado. Devuelve null si algo falla.
    const guardarAudio = async (m: any): Promise<{ path: string; tipo: string } | null> => {
      try {
        const tk = Deno.env.get('WA_TOKEN')
        const id = m.audio?.id
        const k = key(m.from)
        if (!tk || !id || !k) return null
        const info: any = await (await fetch(`${GRAPH}/${id}`, { headers: { Authorization: `Bearer ${tk}` } })).json()
        if (!info?.url) return null
        const f = await fetch(info.url, { headers: { Authorization: `Bearer ${tk}` } })
        if (!f.ok) return null
        const buf = new Uint8Array(await f.arrayBuffer())
        if (!buf.length || buf.length > 16 * 1024 * 1024) return null
        const mime = String(m.audio?.mime_type ?? info.mime_type ?? 'audio/ogg').split(';')[0].trim()
        const ext = mime.includes('mpeg') ? 'mp3' : (mime.includes('mp4') || mime.includes('aac')) ? 'm4a' : mime.includes('amr') ? 'amr' : 'ogg'
        const path = `${k}/${String(m.id ?? id).replace(/[^A-Za-z0-9_.=-]/g, '')}.${ext}`
        const up = await admin.storage.from('wa-media').upload(path, buf, { contentType: mime, upsert: true })
        if (up.error) { console.error('wa-cloud audio', up.error.message); return null }
        return { path, tipo: mime }
      } catch (e) {
        console.error('wa-cloud audio', (e as Error).message)
        return null
      }
    }

    // ---- Webhook de Meta ----
    const firma = req.headers.get('x-hub-signature-256')
    if (firma) {
      const secret = Deno.env.get('WA_APP_SECRET')
      if (!secret || !(await firmaOk(raw, firma, secret))) return json({ error: 'Firma inválida' }, 401)
      const ev = JSON.parse(raw)
      for (const en of ev.entry ?? []) {
        for (const ch of en.changes ?? []) {
          const v = ch.value ?? {}
          // Nombre del perfil de WhatsApp de cada remitente (viene en value.contacts)
          const perfiles: Record<string, string> = {}
          for (const ct of v.contacts ?? []) if (ct?.wa_id && ct?.profile?.name) perfiles[String(ct.wa_id)] = String(ct.profile.name).slice(0, 80)
          for (const m of v.messages ?? []) {
            const audio = m.type === 'audio' ? await guardarAudio(m) : null
            const texto = m.type === 'text' ? m.text?.body
              : m.type === 'button' ? m.button?.text
              : m.type === 'interactive' ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title)
              : m.type === 'audio' ? (audio ? '🎤 Nota de voz' : '[audio]')
              : `[${m.type ?? 'mensaje'}]`
            if (texto) {
              await llamarBot({
                accion: 'entrante', telefono: m.from, texto: String(texto),
                media_path: audio?.path ?? null, media_tipo: audio?.tipo ?? null,
                nombre_perfil: perfiles[String(m.from)] ?? null, referral: datosAnuncio(m.referral),
              })
              // El cliente respondió: se abre la ventana de 24 h y salen los mensajes manuales retenidos
              const k = key(m.from)
              if (k) await admin.from('wa_cola').update({ estado: 'pendiente', programado_para: new Date().toISOString(), error: null, hecho_at: null, tomado_at: null }).eq('telefono_key', k).eq('estado', 'retenido')
            }
          }
          for (const st of v.statuses ?? []) {
            const e0 = (st.errors ?? [])[0] ?? {}
            await admin.from('wa_estados').insert({
              wamid: st.id ?? null, destino: st.recipient_id ?? null, estado: st.status ?? null,
              codigo: e0.code ?? null, detalle: e0.error_data?.details ?? e0.message ?? e0.title ?? null,
            })
            if (st.status === 'failed') console.error('wa-cloud estado fallido', JSON.stringify(st.errors ?? []).slice(0, 300))
          }
        }
      }
      return json({ ok: true })
    }

    // ---- Acciones internas (cron / prueba) ----
    const clave = req.headers.get('x-bot-key') ?? ''
    if (!clave || clave !== cfg.bot_key) return json({ error: 'No autorizado' }, 401)
    const body = (() => { try { return JSON.parse(raw || '{}') } catch { return {} } })()
    const accion = String(body.accion ?? '')

    const token = Deno.env.get('WA_TOKEN'), phone = Deno.env.get('WA_PHONE_ID')
    if (!token || !phone) return json({ error: 'Faltan WA_TOKEN o WA_PHONE_ID en los secretos' }, 500)

    const enviarMeta = async (payload: Record<string, unknown>) => {
      const r = await fetch(`${GRAPH}/${phone}/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
      }).catch(() => null)
      if (!r) return { ok: false, error: 'No se pudo conectar con Meta', code: 0 }
      const j = await r.json().catch(() => ({}))
      if (!r.ok) return { ok: false, error: `${j?.error?.message ?? 'Error de Meta'} (código ${j?.error?.code ?? r.status})`, code: Number(j?.error?.code ?? 0) }
      return { ok: true, error: '', code: 0, wamid: j?.messages?.[0]?.id, wa_id: j?.contacts?.[0]?.wa_id }
    }
    const plantillaPayload = (to: string, plantilla: string, nombre: string, tk: string) => ({
      to, type: 'template',
      template: {
        name: plantilla, language: { code: IDIOMA },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: nombre }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: tk }] },
        ],
      },
    })
    const gestionPayload = (to: string, nombre: string) => ({
      to, type: 'template',
      template: { name: PLANTILLA_MANUAL, language: { code: IDIOMA }, components: [{ type: 'body', parameters: [{ type: 'text', text: nombre }] }] },
    })

    const waba = Deno.env.get('WA_WABA_ID') ?? WABA_DEFECTO
    const gget = async (ruta: string) => {
      const r = await fetch(`${GRAPH}/${ruta}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
      if (!r) return { error: 'No se pudo conectar con Meta' }
      return await r.json().catch(() => ({ error: 'Respuesta inválida' }))
    }

    if (accion === 'info') {
      const [numero, numeros, plantillas] = await Promise.all([
        gget(`${phone}?fields=display_phone_number,verified_name,quality_rating`),
        gget(`${waba}/phone_numbers?fields=id,display_phone_number,verified_name,status`),
        gget(`${waba}/message_templates?fields=name,language,status&limit=50`),
      ])
      return json({ phone_id_configurado: phone, waba, numero, numeros_de_la_cuenta: numeros, plantillas })
    }

    if (accion === 'plantillas') {
      const j: any = await gget(`${waba}/message_templates?fields=name,language,status,category,rejected_reason&limit=50`)
      return json(j?.error ? { error: j.error?.message ?? j.error, code: j.error?.code } : { plantillas: j.data ?? [] }, j?.error ? 502 : 200)
    }

    if (accion === 'hello') {
      const num = String(body.numero ?? '').replace(/\D/g, '')
      if (num.length < 10) return json({ error: 'Número inválido' }, 400)
      const r = await enviarMeta({ to: num, type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } })
      return json(r, r.ok ? 200 : 502)
    }

    if (accion === 'gestion') {
      const num = String(body.numero ?? '').replace(/\D/g, '')
      if (num.length < 10) return json({ error: 'Número inválido' }, 400)
      const r = await enviarMeta(gestionPayload(num, 'Prueba'))
      return json({ ...r, plantilla: PLANTILLA_MANUAL }, r.ok ? 200 : 502)
    }

    if (accion === 'prueba') {
      const num = String(body.numero ?? '').replace(/\D/g, '')
      if (num.length < 10) return json({ error: 'Número inválido' }, 400)
      const paso = Math.min(Math.max(parseInt(String(body.paso ?? '1'), 10) || 1, 1), PLANTILLAS.length)
      const r = await enviarMeta(plantillaPayload(num, PLANTILLAS[paso - 1], 'Prueba', '00000000-0000-0000-0000-000000000000'))
      return json({ ...r, plantilla: PLANTILLAS[paso - 1] }, r.ok ? 200 : 502)
    }

    if (accion !== 'enviar') return json({ error: 'Acción inválida' }, 400)
    if (cfg.canal !== 'api' || !cfg.activo) return json({ job: null, motivo: 'canal API inactivo' })

    await admin.from('wa_config').update({ bot_visto_at: new Date().toISOString() }).eq('id', 1)
    // Mensajes retenidos que el cliente nunca respondió: se cancelan a los RETENIDO_DIAS días
    await admin.from('wa_cola').update({ estado: 'cancelado', error: 'El cliente no respondió a la plantilla: mensaje no enviado' })
      .eq('estado', 'retenido').lt('hecho_at', new Date(Date.now() - RETENIDO_DIAS * 86400000).toISOString())
    await admin.rpc('wa_programar')
    const { data: job } = await admin.rpc('wa_tomar_siguiente')
    if (!job) return json({ job: null })

    const reportar = (ok: boolean, error = '', extra: Record<string, unknown> = {}) =>
      llamarBot({ accion: 'resultado', id: job.id, ok, error, ...extra })

    // La API oficial no valida números de antemano: se asume válido y un envío fallido lo marca inválido
    if (job.tipo === 'validar') { await reportar(true, '', { existe: true }); return json({ job: job.id, tipo: 'validar' }) }
    if (job.grupo_id) { await reportar(false, 'La API oficial de WhatsApp no permite enviar a grupos'); return json({ job: job.id, error: 'grupo' }) }

    const numero = String(job.numero ?? '').replace(/\D/g, '')
    const k = key(numero)
    const { data: c } = k ? await admin.from('wa_contactos').select('ultimo_entrante_at, recordatorios_enviados').eq('telefono_key', k).maybeSingle() : { data: null }
    const dentroVentana = !!c?.ultimo_entrante_at && Date.now() - new Date(c.ultimo_entrante_at).getTime() < 24 * 3600 * 1000

    const buscarLead = async () => {
      const { data: cand } = await admin.from('leads').select('id, nombre, telefono, created_at').ilike('telefono', '%' + numero.slice(-4) + '%').order('created_at', { ascending: false })
      return (cand ?? []).find((l) => key(l.telefono) === k) ?? null
    }
    const primerNombre = (n: unknown) => {
      const p = String(n ?? '').trim().split(/\s+/)[0] ?? ''
      return !p || /[@0-9]/.test(p) ? '👋' : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()
    }

    let r: { ok: boolean; error: string; code: number }
    let retenido = false
    if (dentroVentana) {
      r = await enviarMeta({ to: numero, type: 'text', text: { body: String(job.cuerpo ?? '').slice(0, 4000) } })
    } else if (job.origen === 'manual') {
      // Si ya hay otro mensaje retenido para este contacto, la plantilla ya se envió: este espera junto con el anterior
      if (k) {
        const { data: yaRetenido } = await admin.from('wa_cola').select('id').eq('telefono_key', k).eq('estado', 'retenido').neq('id', job.id).limit(1)
        if (yaRetenido && yaRetenido.length) {
          await admin.from('wa_cola').update({ estado: 'retenido', error: 'Esperando la respuesta del cliente a la plantilla ya enviada.', hecho_at: new Date().toISOString() }).eq('id', job.id)
          return json({ job: job.id, ok: true, retenido: true, plantilla: false })
        }
      }
      // Ventana cerrada: se abre la conversación con la plantilla y el texto queda retenido hasta que el cliente responda
      const lead = await buscarLead()
      const nombre = primerNombre(lead?.nombre)
      r = await enviarMeta(gestionPayload(numero, nombre))
      retenido = r.ok
    } else if (job.origen === 'recordatorio') {
      // Fuera de la ventana de 24 h solo se pueden enviar plantillas aprobadas
      const plantilla = PLANTILLAS[Math.min(Number(c?.recordatorios_enviados ?? 0), PLANTILLAS.length - 1)]
      const lead = await buscarLead()
      if (!lead) { await reportar(false, 'No se encontró el lead de ese teléfono'); return json({ job: job.id, error: 'sin lead' }) }
      let { data: tk } = await admin.from('leads_tokens').select('token').eq('lead_id', lead.id).order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (!tk) { const ins = await admin.from('leads_tokens').insert({ lead_id: lead.id }).select('token').single(); tk = ins.data }
      const nombre = primerNombre(lead.nombre)
      r = await enviarMeta(plantillaPayload(numero, plantilla, nombre, String(tk?.token ?? '')))
      if (r.ok) await admin.from('wa_cola').update({ cuerpo: `Hola ${nombre}, tu solicitud de leasing en Phenix Leasing sigue pendiente: te enviamos el enlace para completar tus datos. [plantilla ${plantilla}]` }).eq('id', job.id)
    } else {
      r = { ok: false, error: 'Fuera de la ventana de 24 h: solo se pueden enviar plantillas aprobadas. Esperar a que el cliente escriba.', code: 0 }
    }

    // 131026 = el mensaje no se puede entregar (el número no tiene WhatsApp)
    if (!r.ok && r.code === 131026 && k) await admin.from('wa_contactos').update({ estado: 'invalido', error_detalle: 'El número no tiene WhatsApp' }).eq('telefono_key', k)

    if (retenido) {
      await admin.from('wa_cola').update({ estado: 'retenido', error: 'Se envió la plantilla de contacto. Tu mensaje sale cuando el cliente responda.', hecho_at: new Date().toISOString() }).eq('id', job.id)
      if (k) await admin.from('wa_mensajes').insert({ telefono_key: k, direccion: 'out', origen: 'manual', cuerpo: `[Plantilla ${PLANTILLA_MANUAL} enviada: el cliente todavía no respondió. Tu mensaje queda retenido y sale cuando responda]` })
      return json({ job: job.id, ok: true, retenido: true })
    }
    await reportar(r.ok, r.error)
    return json({ job: job.id, ok: r.ok, error: r.ok ? undefined : r.error })
  } catch (e) {
    console.error('wa-cloud', (e as Error).message)
    return json({ error: 'Error inesperado' }, 500)
  }
})
