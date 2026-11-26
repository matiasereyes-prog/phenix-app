import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// API para el bot de WhatsApp (conectado por QR). Autenticación: header x-bot-key (clave en wa_config).
//  accion=siguiente  -> {job} con el próximo trabajo (validar teléfono o enviar mensaje), o {job:null}
//  accion=resultado  -> {id, ok, existe?, error?} informa cómo salió el trabajo
//  accion=entrante   -> {telefono?, texto, grupo_id?, grupo_nombre?, mencion?, media_path?, media_tipo?, nombre_perfil?, referral?} mensaje recibido
// Si wa_config.canal = 'api', la cola la procesa la función wa-cloud y este bot no toma trabajos.
//
// Número desconocido (escribe directo, por ejemplo desde un anuncio de Meta "clic a WhatsApp"):
// se crea un lead con canal 'whatsapp' (origen_formulario 'whatsapp'), usando el nombre del perfil de
// WhatsApp y, si vino de un anuncio, la campaña y el ctwa_clid. Así el CRM lo reconoce y se puede responder.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const key = (t: unknown): string | null => {
  const d = String(t ?? '').replace(/\D/g, '')
  return d.length >= 8 ? d.slice(-10) : null
}
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
const recorte = (s: string, n = 300) => (s.length > n ? s.slice(0, n) + '…' : s)

const BAJA = [/no me escriban/, /no me escribas/, /dejen de escribir/, /deja de escribir/, /no me molesten/, /no me contacten/, /no quiero que me escriban/, /sacame de la lista/, /\bstop\b/, /de baja/]

Deno.serve(async (req) => {
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const { data: cfg } = await admin.from('wa_config').select('*').eq('id', 1).maybeSingle()
    if (!cfg) return json({ error: 'Sin configuración' }, 500)
    const clave = req.headers.get('x-bot-key') ?? ''
    if (!clave || clave !== cfg.bot_key) return json({ error: 'No autorizado' }, 401)

    const url = new URL(req.url)
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    const accion = String(body.accion ?? url.searchParams.get('accion') ?? '')

    // Con el canal API el "visto" lo marca wa-cloud; el bot QR solo lo marca si es el canal activo
    if (cfg.canal !== 'api') await admin.from('wa_config').update({ bot_visto_at: new Date().toISOString() }).eq('id', 1)

    // Leads que comparten un teléfono
    const leadsDe = async (k: string) => {
      const { data } = await admin.from('leads').select('id, nombre, estado, telefono').ilike('telefono', '%' + k.slice(-4) + '%')
      return (data ?? []).filter((l) => key(l.telefono) === k)
    }
    const nota = async (k: string, tipo: string, descripcion: string, responsable: string) => {
      const leads = await leadsDe(k)
      if (leads.length) await admin.from('leads_historial').insert(leads.map((l) => ({ lead_id: l.id, tipo, descripcion, responsable })))
    }
    const avisar = async (asunto: string, detalle: string) => {
      try {
        const apiKey = Deno.env.get('RESEND_API_KEY')
        if (!apiKey || !cfg.aviso_email) return
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'Phenix Leasing <noreply@phenixleasing.com>',
            to: [cfg.aviso_email],
            subject: asunto,
            text: detalle + '\n\nPhenix Leasing — notificación automática del bot de WhatsApp',
          }),
        })
      } catch (e) { console.error('avisar', (e as Error).message) }
    }

    // Alta automática de un lead para un número que escribió y no está en ningún lead.
    // Solo la ejecución que crea el contacto da de alta el lead (si llegan dos mensajes juntos, no se duplica).
    const altaLeadWhatsApp = async (k: string, b: Record<string, unknown>, texto: string) => {
      const numero = String(b.telefono ?? '').replace(/\D/g, '')
      if (numero.length < 10) return []
      const ahora = new Date().toISOString()
      const { data: nuevo } = await admin.from('wa_contactos')
        .upsert({ telefono_key: k, numero, estado: 'valido', validado_at: ahora }, { onConflict: 'telefono_key', ignoreDuplicates: true })
        .select('telefono_key')
      if (!nuevo || !nuevo.length) {
        // El contacto ya existía: puede que otra ejecución esté creando el lead en este momento
        await new Promise((r) => setTimeout(r, 1500))
        const otros = await leadsDe(k)
        if (otros.length) return otros
      }

      const perfil = String(b.nombre_perfil ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
      const ref = b.referral && typeof b.referral === 'object' ? b.referral as Record<string, unknown> : null
      const titulo = ref ? String(ref.headline ?? '').trim() : ''
      const idAnuncio = ref ? String(ref.source_id ?? '').trim() : ''
      const obs = ['Escribió directo por WhatsApp: "' + recorte(texto, 300) + '"']
      if (ref) obs.push('Llegó desde un anuncio de Meta' + (titulo ? ': "' + recorte(titulo, 120) + '"' : '') + (idAnuncio ? ' (ID ' + idAnuncio + ')' : '') + (ref.source_url ? ' — ' + String(ref.source_url).slice(0, 300) : ''))

      const { data: lead, error } = await admin.from('leads').insert({
        nombre: perfil || 'WhatsApp +' + numero,
        email: '',
        telefono: '+' + numero,
        canal: 'whatsapp',
        origen_formulario: 'whatsapp',
        red_origen: ref ? 'Meta' : null,
        campana: ref ? (recorte(titulo, 150) || idAnuncio || null) : null,
        meta_ctwa_clid: ref && ref.ctwa_clid ? String(ref.ctwa_clid).slice(0, 300) : null,
        observaciones: obs.join('\n'),
      }).select('id, nombre, estado, telefono').single()
      if (error || !lead) { console.error('wa-bot alta lead', error?.message); return [] }

      await admin.from('leads_historial').insert({
        lead_id: lead.id, tipo: 'nota', responsable: 'Automático',
        descripcion: 'Lead creado automáticamente: el cliente escribió directo por WhatsApp' + (ref ? ' desde un anuncio de Meta' : '') + '.',
      })
      await avisar('Nuevo lead por WhatsApp: ' + lead.nombre,
        'Escribió un número que no estaba en el CRM y se creó el lead.\n\nNombre: ' + lead.nombre + '\nTeléfono: +' + numero + '\n' + obs.join('\n') + '\n\nRespondelo desde WhatsApp → Conversaciones en el CRM.')
      return [lead]
    }

    if (accion === 'siguiente') {
      if (cfg.canal === 'api') return json({ job: null, canal: 'api' })
      await admin.rpc('wa_programar')
      const { data: job } = await admin.rpc('wa_tomar_siguiente')
      return json({ job: job ?? null })
    }

    if (accion === 'resultado') {
      const id = Number(body.id)
      const ok = body.ok === true
      const { data: job } = await admin.from('wa_cola').select('*').eq('id', id).maybeSingle()
      if (!job) return json({ error: 'Trabajo inexistente' }, 404)
      const ahora = new Date().toISOString()
      const k = job.telefono_key as string | null
      const detalle = recorte(String(body.error ?? ''), 200)

      if (job.tipo === 'validar') {
        if (ok && body.existe === true) {
          await admin.from('wa_cola').update({ estado: 'enviado', hecho_at: ahora }).eq('id', id)
          await admin.from('wa_contactos').update({ estado: 'valido', validado_at: ahora, error_detalle: null }).eq('telefono_key', k)
        } else if (ok) {
          await admin.from('wa_cola').update({ estado: 'enviado', hecho_at: ahora, error: 'El número no tiene WhatsApp' }).eq('id', id)
          await admin.from('wa_contactos').update({ estado: 'invalido', validado_at: ahora, error_detalle: 'El número no tiene WhatsApp' }).eq('telefono_key', k)
          await nota(k!, 'nota', 'WhatsApp: el teléfono no tiene WhatsApp o es inválido (' + job.numero + ').', 'Bot')
          await avisar('WhatsApp: teléfono inválido', 'El número ' + job.numero + ' no tiene WhatsApp o es inválido. Revisá el lead en el CRM.')
        } else if ((job.intentos ?? 0) < 2) {
          await admin.from('wa_cola').update({ estado: 'pendiente', intentos: (job.intentos ?? 0) + 1, error: detalle, programado_para: new Date(Date.now() + 10 * 60 * 1000).toISOString() }).eq('id', id)
        } else {
          await admin.from('wa_cola').update({ estado: 'error', hecho_at: ahora, error: detalle }).eq('id', id)
          await admin.from('wa_contactos').update({ estado: 'error', error_detalle: detalle }).eq('telefono_key', k)
          await nota(k!, 'nota', 'WhatsApp: no se pudo validar el teléfono (' + job.numero + '). ' + detalle, 'Bot')
          await avisar('WhatsApp: error al validar un teléfono', 'No se pudo validar ' + job.numero + '. ' + detalle)
        }
        return json({ ok: true })
      }

      // mensaje
      const manual = job.origen === 'manual'
      if (ok) {
        await admin.from('wa_cola').update({ estado: 'enviado', hecho_at: ahora }).eq('id', id)
        await admin.from('wa_mensajes').insert({ telefono_key: k, grupo_id: job.grupo_id, direccion: 'out', origen: job.origen, cuerpo: job.cuerpo })
        if (k) {
          const { data: c } = await admin.from('wa_contactos').select('recordatorios_enviados').eq('telefono_key', k).maybeSingle()
          const cambios: Record<string, unknown> = {
            ultimo_saliente_at: ahora,
            recordatorios_enviados: (c?.recordatorios_enviados ?? 0) + (job.origen === 'recordatorio' ? 1 : 0),
          }
          if (manual) cambios.requiere_atencion = false
          await admin.from('wa_contactos').update(cambios).eq('telefono_key', k)
          if (manual) await nota(k, 'whatsapp', 'Mensaje enviado por WhatsApp desde el CRM: "' + recorte(String(job.cuerpo ?? ''), 200) + '"', job.creado_por || 'Equipo')
          else await nota(k, 'whatsapp', 'Mensaje automático por WhatsApp: "' + recorte(String(job.cuerpo ?? ''), 200) + '"', 'Bot')
        }
      } else {
        await admin.from('wa_cola').update({ estado: 'error', hecho_at: ahora, error: detalle }).eq('id', id)
        if (k) await nota(k, 'nota', 'WhatsApp: no se pudo enviar el mensaje' + (manual ? '' : ' automático') + '. ' + detalle, 'Bot')
        await avisar('WhatsApp: error al enviar un mensaje', 'No se pudo enviar a ' + (job.numero ?? job.grupo_id) + '. ' + detalle)
      }
      return json({ ok: true })
    }

    if (accion === 'entrante') {
      const texto = String(body.texto ?? '').trim()
      if (!texto) return json({ error: 'Falta texto' }, 400)
      const grupo = body.grupo_id ? String(body.grupo_id) : null
      const k = key(body.telefono)
      const t = norm(texto)

      await admin.from('wa_mensajes').insert({
        telefono_key: k, grupo_id: grupo, grupo_nombre: body.grupo_nombre ? String(body.grupo_nombre) : null,
        direccion: 'in', origen: 'cliente', cuerpo: recorte(texto, 2000),
        media_path: body.media_path ? String(body.media_path).slice(0, 300) : null,
        media_tipo: body.media_tipo ? String(body.media_tipo).slice(0, 80) : null,
      })

      let responder = false
      let leadNuevo = false
      if (!grupo && k) {
        let leads = await leadsDe(k)
        if (!leads.length) { leads = await altaLeadWhatsApp(k, body, texto); leadNuevo = leads.length > 0 }
        if (leads.length) {
          const ahora = new Date().toISOString()
          await admin.from('wa_contactos').upsert({ telefono_key: k, numero: body.telefono ? String(body.telefono).replace(/\D/g, '') : null }, { onConflict: 'telefono_key', ignoreDuplicates: true })
          // Si el cliente nos escribe, el número tiene WhatsApp
          await admin.from('wa_contactos').update({ ultimo_entrante_at: ahora, requiere_atencion: true, estado: 'valido', error_detalle: null }).eq('telefono_key', k)
          await admin.from('wa_cola').update({ estado: 'cancelado', hecho_at: ahora }).eq('telefono_key', k).eq('tipo', 'mensaje').eq('origen', 'recordatorio').eq('estado', 'pendiente')
          await nota(k, 'whatsapp', 'El cliente escribió por WhatsApp: "' + recorte(texto, 300) + '"', 'Cliente')
          if (BAJA.some((re) => re.test(t))) {
            await admin.from('wa_contactos').update({ no_molestar: true }).eq('telefono_key', k)
            await nota(k, 'nota', 'El cliente pidió no recibir más mensajes por WhatsApp. Bot desactivado para este contacto.', 'Bot')
            return json({ guardado: true, respuesta: false, baja: true, lead_nuevo: leadNuevo })
          }
          const { data: c } = await admin.from('wa_contactos').select('respuestas_auto, no_molestar').eq('telefono_key', k).maybeSingle()
          responder = !!c?.respuestas_auto && !c?.no_molestar
        }
      } else if (grupo) {
        responder = body.mencion === true
      }

      if (responder) {
        const { data: reglas } = await admin.from('wa_reglas').select('*').eq('activa', true).order('orden', { ascending: true })
        const regla = (reglas ?? []).find((r) => (r.palabras ?? []).some((p: string) => norm(String(p)).length > 0 && t.includes(norm(String(p)))))
        if (regla) {
          const numero = body.telefono ? String(body.telefono).replace(/\D/g, '') : null
          await admin.from('wa_cola').insert({
            tipo: 'mensaje', telefono_key: k, numero: grupo ? null : numero, grupo_id: grupo, cuerpo: regla.respuesta,
            origen: 'respuesta_auto', programado_para: new Date(Date.now() + (15 + Math.floor(Math.random() * 30)) * 1000).toISOString(),
          })
          return json({ guardado: true, respuesta: true, regla: regla.nombre, lead_nuevo: leadNuevo })
        }
      }
      return json({ guardado: true, respuesta: false, lead_nuevo: leadNuevo })
    }

    return json({ error: 'Acción inválida' }, 400)
  } catch (e) {
    console.error('wa-bot', (e as Error).message)
    return json({ error: 'Error inesperado' }, 500)
  }
})
