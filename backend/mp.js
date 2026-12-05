// Integración con Mercado Pago: OAuth (conectar cuenta del usuario), lectura de
// cobros recibidos y refresco de tokens. Los tokens se guardan CIFRADOS con el
// mismo esquema AES-256-GCM del certificado (crypto-ws.js). Nunca se devuelven
// al frontend. Solo leemos pagos entrantes; nunca movemos dinero.
import crypto from 'crypto'
import { cifrar, descifrar } from './crypto-ws.js'

const CLIENT_ID = process.env.MP_CLIENT_ID
const CLIENT_SECRET = process.env.MP_CLIENT_SECRET
const REDIRECT_URI =
  process.env.MP_REDIRECT_URI || 'https://app-facturacion-backend.onrender.com/mp/oauth/callback'

const AUTH_BASE = 'https://auth.mercadopago.com/authorization'
const API = 'https://api.mercadopago.com'

export function mpConfigurado() {
  return Boolean(CLIENT_ID && CLIENT_SECRET)
}

// --------- state firmado (para el callback de OAuth, que llega sin sesión) ---------
// El state lleva el userId y el origen del frontend (para volver ahí), firmado con
// HMAC usando el mismo secreto del cifrado. Así el callback confía en quién es.
function hmac(data) {
  const secret = process.env.WS_KEY_ENC_SECRET || CLIENT_SECRET || 'mp-state'
  return crypto.createHmac('sha256', String(secret)).update(data).digest('base64url')
}
export function firmarState(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${hmac(body)}`
}
export function verificarState(state) {
  if (!state || typeof state !== 'string' || !state.includes('.')) return null
  const [body, sig] = state.split('.')
  if (hmac(body) !== sig) return null
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

// --------- URLs y tokens ---------
export function urlAutorizacion(state) {
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    platform_id: 'mp',
    redirect_uri: REDIRECT_URI,
    scope: 'offline_access read',
    state,
  })
  return `${AUTH_BASE}?${p.toString()}`
}

async function tokenRequest(body) {
  const r = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    throw new Error(j.message || j.error || `Mercado Pago devolvió ${r.status}`)
  }
  return j
}

export function intercambiarCodigo(code) {
  return tokenRequest({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
  })
}

export function refrescarToken(refreshToken) {
  return tokenRequest({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
}

// Guarda/actualiza la conexión (tokens cifrados) en mp_cuentas.
export async function guardarConexion(supabaseAdmin, userId, tok) {
  const expira = tok.expires_in
    ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString()
    : null
  const fila = {
    user_id: userId,
    mp_user_id: tok.user_id != null ? String(tok.user_id) : null,
    access_token_enc: cifrar(tok.access_token),
    refresh_token_enc: tok.refresh_token ? cifrar(tok.refresh_token) : null,
    token_expira: expira,
    updated_at: new Date().toISOString(),
  }
  // upsert conservando auto_facturar / producto_default_id si ya existían.
  const { error } = await supabaseAdmin.from('mp_cuentas').upsert(fila, { onConflict: 'user_id' })
  if (error) throw new Error(error.message)
}

// Devuelve un access_token válido, refrescándolo si está por vencer (<30 días).
export async function accessTokenValido(supabaseAdmin, userId) {
  const { data: cta, error } = await supabaseAdmin
    .from('mp_cuentas')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!cta || !cta.access_token_enc) return null

  const vencePronto =
    !cta.token_expira ||
    new Date(cta.token_expira).getTime() - Date.now() < 30 * 24 * 60 * 60 * 1000

  if (vencePronto && cta.refresh_token_enc) {
    try {
      const nuevo = await refrescarToken(descifrar(cta.refresh_token_enc))
      await guardarConexion(supabaseAdmin, userId, nuevo)
      return { accessToken: nuevo.access_token, mpUserId: cta.mp_user_id }
    } catch {
      // si falla el refresco seguimos con el token actual (puede seguir sirviendo).
    }
  }
  return { accessToken: descifrar(cta.access_token_enc), mpUserId: cta.mp_user_id }
}

// --------- lectura de cobros ---------
// Busca los últimos pagos APROBADOS (entradas) de la cuenta.
export async function buscarPagos(accessToken, { limit = 50, offset = 0, status = 'approved' } = {}) {
  const p = new URLSearchParams({
    sort: 'date_created',
    criteria: 'desc',
    limit: String(limit),
    offset: String(offset),
  })
  if (status) p.set('status', status) // status = null → todos los estados (diagnóstico)
  const r = await fetch(`${API}/v1/payments/search?${p.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.message || `Mercado Pago devolvió ${r.status} al buscar pagos`)
  return j.results || []
}

// Trae varias páginas de pagos aprobados (más historial, no solo los últimos 50).
export async function buscarPagosTodos(accessToken, { pagina = 50, maxPaginas = 8 } = {}) {
  let todos = []
  for (let i = 0; i < maxPaginas; i++) {
    const page = await buscarPagos(accessToken, { limit: pagina, offset: i * pagina })
    todos = todos.concat(page)
    if (page.length < pagina) break
  }
  return todos
}

// Diagnóstico: ¿qué cuenta de Mercado Pago quedó conectada?
export async function obtenerUsuario(accessToken) {
  const r = await fetch(`${API}/users/me`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  })
  return r.json().catch(() => ({}))
}

// Diagnóstico: datos públicos de otro usuario de MP (por id), si la API los deja ver.
export async function obtenerUsuarioPorId(accessToken, id) {
  const r = await fetch(`${API}/users/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  })
  const j = await r.json().catch(() => ({}))
  return { status: r.status, data: j }
}

// Diagnóstico (solo GET): configuración y lista de los reportes de cuenta de MP, para ver
// qué columnas ofrecen. No programa ni modifica nada.
export async function consultarReportes(accessToken) {
  const rutas = [
    '/v1/account/settlement_report/config',
    '/v1/account/release_report/config',
    '/v1/account/settlement_report/list',
  ]
  const out = {}
  for (const ruta of rutas) {
    try {
      const r = await fetch(`${API}${ruta}`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      })
      const j = await r.json().catch(() => null)
      out[ruta] = { status: r.status, data: Array.isArray(j) ? j.slice(0, 3) : j }
    } catch (e) {
      out[ruta] = { error: String((e && e.message) || e) }
    }
  }
  return out
}

export async function obtenerPago(accessToken, id) {
  const r = await fetch(`${API}/v1/payments/${id}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.message || `Mercado Pago devolvió ${r.status} al leer el pago`)
  return j
}

// Normaliza un pago de MP a nuestra fila de mp_cobros.
export function pagoAFila(userId, pago) {
  return {
    user_id: userId,
    mp_payment_id: String(pago.id),
    monto: pago.transaction_amount ?? null,
    descripcion: pago.description || pago.additional_info?.items?.[0]?.title || '',
    medio: pago.payment_method_id || pago.payment_type_id || null,
    estado: pago.status || null,
    fecha: pago.date_approved || pago.date_created || null,
    pagador_nombre: nombrePagador(pago) || null,
  }
}

// Documento (CUIT/DNI) del pagador, solo dígitos.
function docPagador(p) {
  const n = p?.payer?.identification?.number
  return n ? String(n).replace(/\D/g, '') : ''
}

// ¿Es una VENTA (cobro a facturar)? Plata que ENTRÓ a la cuenta pagada por OTRA
// PERSONA: el usuario cobra (collector) y pagó alguien distinto. Para blindarlo,
// si tenemos el documento del titular, exigimos que el documento del pagador sea
// DISTINTO — así una transferencia que el titular se hace desde otra cuenta suya
// (mismo CUIT/DNI) queda afuera aunque el id de MP sea otro. Excluye además lo que
// el usuario pagó (collector = otro) y sus cargas/transferencias propias.
// Devuelve el MOTIVO por el que un pago se descarta, o null si es un cobro válido.
function motivoDescarte(p, mpUserId, ownerDoc, ownerName) {
  if (!p) return 'sin datos'
  if (p.status !== 'approved') return `estado ${p.status}`
  if (!(Number(p.transaction_amount) > 0)) return 'monto no positivo'
  // Desembolsos de préstamos de Mercado Pago: es plata prestada, no una venta.
  if (/loan origination/i.test(p.description || '') || /^creditos@mercadopago\.com$/i.test(p.payer?.email || '')) {
    return 'préstamo de Mercado Pago (no es una venta)'
  }
  if (!mpUserId) return null
  const col = p.collector_id ?? p.collector?.id
  const pay = p.payer?.id ?? p.payer_id
  if (String(col) !== String(mpUserId)) return 'no entró a su cuenta (collector distinto)'
  if (esTransferenciaBancaria(p)) {
    // MP informa estas transferencias (CBU/CVU/alias) con el titular como pagador, así que
    // no se puede comparar documento ni id. Solo descartamos si el banco informa que el
    // remitente real es el mismo titular.
    const bn = nombreBanco(p)
    if (bn && ownerName && normNombre(bn) === normNombre(ownerName)) return 'transferencia propia (mismo nombre)'
    return null
  }
  if (String(pay) === String(mpUserId)) return 'pagador = su propia cuenta de MP'
  if (ownerDoc) {
    const pd = docPagador(p)
    if (pd && pd === String(ownerDoc)) return 'mismo documento que el titular'
  }
  return null
}

// Transferencia bancaria entrante (CBU/CVU/alias): MP la registra como account_fund.
function esTransferenciaBancaria(p) {
  return (
    p?.operation_type === 'account_fund' &&
    (p?.payment_type_id === 'bank_transfer' || p?.payment_method_id === 'cvu')
  )
}
function nombreBanco(p) {
  const n = p?.point_of_interaction?.transaction_data?.bank_info?.payer?.long_name
  return n ? String(n).trim() : ''
}
function normNombre(n) {
  return String(n).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ')
}

function esEntrada(p, mpUserId, ownerDoc, ownerName) {
  return motivoDescarte(p, mpUserId, ownerDoc, ownerName) === null
}

// Nombre de quien pagó/transfirió. Los pagos normales traen payer.first/last_name;
// las transferencias bancarias suelen traerlo en bank_info (long_name).
export function nombrePagador(p) {
  const f = [p?.payer?.first_name, p?.payer?.last_name].filter(Boolean).join(' ').trim()
  if (f) return f
  const bi = p?.point_of_interaction?.transaction_data?.bank_info?.payer?.long_name
  if (bi) return String(bi).trim()
  if (esTransferenciaBancaria(p)) return 'Transferencia bancaria' // el remitente real no lo informa la API
  return p?.payer?.email || ''
}

// Diagnóstico (solo lectura): resumen de pagos recientes SIN filtrar, con el motivo
// por el que cada uno se aceptaría o se descartaría. No incluye datos sensibles de más.
export function resumenDiagnostico(p, mpUserId, ownerDoc, ownerName) {
  const motivo = motivoDescarte(p, mpUserId, ownerDoc, ownerName)
  return {
    id: p.id,
    fecha: p.date_approved || p.date_created,
    monto: p.transaction_amount,
    status: p.status,
    status_detail: p.status_detail,
    operation_type: p.operation_type,
    payment_type: p.payment_type_id,
    payment_method: p.payment_method_id,
    descripcion: p.description,
    collector_id: p.collector_id ?? p.collector?.id,
    payer_id: p.payer?.id ?? p.payer_id,
    payer_doc: docPagador(p) || null,
    nombre_pagador: nombrePagador(p) || null,
    bank_payer: p.point_of_interaction?.transaction_data?.bank_info?.payer?.long_name || null,
    resultado: motivo === null ? 'ACEPTADO' : `DESCARTADO: ${motivo}`,
  }
}

// Inserta cobros nuevos (ignora los que ya existen para no pisar 'facturado').
// Devuelve las filas efectivamente insertadas (nuevas). Solo entradas (cobros).
export async function guardarCobrosNuevos(supabaseAdmin, userId, pagos, mpUserId, ownerDoc, ownerName, resolverNombre) {
  const filas = []
  const resueltos = new Set() // ids de pago cuyo nombre salió del padrón
  for (const p of pagos.filter((x) => esEntrada(x, mpUserId, ownerDoc, ownerName))) {
    const fila = pagoAFila(userId, p)
    const doc = docPagador(p)
    // MP→MP solo trae el email: con el CUIT/CUIL del pagador buscamos su nombre en el padrón.
    if (resolverNombre && doc.length === 11 && (!fila.pagador_nombre || fila.pagador_nombre.includes('@'))) {
      const n = await resolverNombre(doc)
      if (n) {
        fila.pagador_nombre = n
        resueltos.add(fila.mp_payment_id)
      }
    }
    filas.push(fila)
  }
  if (filas.length === 0) return []
  const { data, error } = await supabaseAdmin
    .from('mp_cobros')
    .upsert(filas, { onConflict: 'user_id,mp_payment_id', ignoreDuplicates: true })
    .select('*')
  if (error) throw new Error(error.message)

  // Completar el nombre en cobros ya guardados que tenían solo email (o nada).
  if (resueltos.size) {
    const { data: viejos } = await supabaseAdmin
      .from('mp_cobros')
      .select('mp_payment_id, pagador_nombre')
      .eq('user_id', userId)
      .in('mp_payment_id', [...resueltos])
    for (const v of viejos || []) {
      if (v.pagador_nombre && !v.pagador_nombre.includes('@')) continue
      const f = filas.find((x) => x.mp_payment_id === v.mp_payment_id)
      if (f?.pagador_nombre) {
        await supabaseAdmin
          .from('mp_cobros')
          .update({ pagador_nombre: f.pagador_nombre })
          .eq('user_id', userId)
          .eq('mp_payment_id', v.mp_payment_id)
      }
    }
  }
  return data || []
}
