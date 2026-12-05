// ─────────────────────────────────────────────────────────────
// Backend de storage para o app.
//
// O app original (agenda) foi escrito para o ambiente Claude, que
// expõe `window.storage` com a API assíncrona:
//
//   await window.storage.get(key, shared)      -> { value } | null
//   await window.storage.set(key, value, shared)
//   await window.storage.delete(key, shared)
//   await window.storage.list(shared)          -> { keys: [...] }
//
// O `shared=true` significa "compartilhado com toda a equipe".
//
// Em index.html já existe um polyfill inline que aponta `window.storage`
// para o localStorage (funciona offline, por dispositivo). Este módulo
// roda DEPOIS e, se houver credenciais do Supabase, troca o backend dos
// dados compartilhados (shared:true) para o Supabase — mantendo a mesma
// API e o localStorage como fallback offline.
//
// 🔐 03/12/2026 — LOGIN DUPLO (transição para o login Google):
// - window.floowAuth: "Entrar com Google" (Supabase Auth). Quem entra pelo Google
//   lê/grava com o próprio login (papel "authenticated"); quem entra pela senha
//   antiga continua com a chave pública, ENQUANTO o banco estiver aberto.
// - Depois que o banco for trancado (SQL seguranca2b), só o login do Google lê.
// - ⚠️ Antes de subir este arquivo: ligar o provedor Google no Supabase do Gestão
//   (Authentication → Sign In / Providers → Google). Sem isso o botão dá erro
//   (a senha antiga continua funcionando, mas o botão não).
// ─────────────────────────────────────────────────────────────

const URL = import.meta.env.VITE_SUPABASE_URL
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY
const TABLE = import.meta.env.VITE_SUPABASE_TABLE || 'agenda_store'
const CHAVE_PRINCIPAL = 'floow-agenda-shared-v9'

export async function initStorageBackend () {
  // `local` = o polyfill de localStorage já instalado pelo index.html.
  const local = window.storage

  if (!URL || !KEY) {
    console.info('[storage] Supabase não configurado — usando localStorage (somente este dispositivo).')
    return
  }

  // import dinâmico: só baixa o SDK do Supabase se ele for realmente usado.
  const { createClient } = await import('@supabase/supabase-js')

  // Cliente principal: se a pessoa entrou pelo Google, as leituras/gravações vão com o login dela.
  const supabase = createClient(URL, KEY, {
    auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'floow-auth' }
  })

  // Cliente "sem login" (chave pública pura): código por e-mail e teste de "banco trancado?".
  const otp = createClient(URL, KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'floow-otp' }
  })

  // volta do Google: o SDK troca o ?code= pela sessão; depois limpa o endereço
  async function sessao () {
    const { data } = await supabase.auth.getSession()
    try {
      const u = new window.URL(location.href)
      if (u.searchParams.has('code') || u.searchParams.has('error_description')) {
        u.searchParams.delete('code'); u.searchParams.delete('error'); u.searchParams.delete('error_code'); u.searchParams.delete('error_description')
        history.replaceState(null, '', u.pathname + (u.search || '') + u.hash)
      }
    } catch (e) { /* nada */ }
    return data && data.session
  }

  window.floowAuth = {
    async email () { const s = await sessao(); return String((s && s.user && s.user.email) || '').trim().toLowerCase() },
    async token () { const s = await sessao(); return (s && s.access_token) || '' },
    async tokenNovo () { const { data } = await supabase.auth.refreshSession(); return (data && data.session && data.session.access_token) || '' },
    async entrarGoogle () {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } }
      })
      if (error) throw new Error(error.message)
    },
    async sair () { try { await supabase.auth.signOut() } catch (e) { /* nada */ } },
    // banco trancado = a chave pública (sem login) já não enxerga a linha principal
    async trancado () {
      const { data, error } = await otp.from(TABLE).select('key').eq('key', CHAVE_PRINCIPAL)
      if (error) return true
      return !(data && data.length)
    },
    // lista de quem pode entrar (tabela "equipe", criada pelo SQL seguranca2a). Só admin logado pelo Google grava.
    async salvarEquipe (lista) {
      const linhas = (lista || [])
        .map(u => ({ email: String(u.email || '').trim().toLowerCase(), nome: String(u.nome || '').trim(), papel: ['admin', 'cs'].includes(u.papel) ? u.papel : 'operacao', ativo: true, atualizado_em: new Date().toISOString() }))
        .filter(u => u.email.includes('@'))
      if (!linhas.length) throw new Error('lista vazia')
      const { error } = await supabase.from('equipe').upsert(linhas, { onConflict: 'email' })
      if (error) throw new Error(error.message)
      // quem saiu da lista perde o acesso (fica inativo, não é apagado)
      const emails = linhas.map(u => u.email)
      const { error: e2 } = await supabase.from('equipe').update({ ativo: false, atualizado_em: new Date().toISOString() })
        .not('email', 'in', '(' + emails.map(e => '"' + e.replace(/"/g, '') + '"').join(',') + ')')
      if (e2) throw new Error(e2.message)
    }
  }

  // 🔐 2 fatores: código de 6 dígitos por e-mail (Supabase Auth), só para quem entra pela senha antiga.
  window.floowOtp = {
    async enviar (email) {
      const { error } = await otp.auth.signInWithOtp({ email: String(email).trim().toLowerCase(), options: { shouldCreateUser: true } })
      if (error) throw new Error(error.message)
    },
    async verificar (email, codigo) {
      const { data, error } = await otp.auth.verifyOtp({ email: String(email).trim().toLowerCase(), token: String(codigo).replace(/\D/g, ''), type: 'email' })
      if (error) throw new Error(error.message)
      try { await otp.auth.signOut() } catch (e) { /* nada */ }
      return !!(data && (data.session || data.user))
    }
  }

  window.storage = {
    async get (key, shared) {
      if (!shared) return local.get(key, shared)
      try {
        const { data, error } = await supabase
          .from(TABLE).select('value').eq('key', key).maybeSingle()
        if (error) throw error
        return data ? { value: data.value } : null
      } catch (e) {
        console.warn('[storage] get falhou — usando cópia local', e)
        return local.get(key, shared)
      }
    },

    async set (key, value, shared) {
      const v = typeof value === 'string' ? value : JSON.stringify(value)
      // sempre guarda uma cópia local (offline-first)
      await local.set(key, v, shared)
      if (!shared) return { ok: true }
      try {
        const { error } = await supabase
          .from(TABLE).upsert({ key, value: v, shared: true }, { onConflict: 'key' })
        if (error) throw error
        return { ok: true }
      } catch (e) {
        console.warn('[storage] set falhou (offline?) — salvo só localmente', e)
        return { ok: false, offline: true }
      }
    },

    async delete (key, shared) {
      await local.delete(key, shared)
      if (!shared) return { ok: true }
      try {
        const { error } = await supabase.from(TABLE).delete().eq('key', key)
        if (error) throw error
      } catch (e) {
        console.warn('[storage] delete falhou', e)
      }
      return { ok: true }
    },

    async list (shared) {
      if (!shared) return local.list(shared)
      try {
        const { data, error } = await supabase.from(TABLE).select('key')
        if (error) throw error
        return { keys: (data || []).map(r => r.key) }
      } catch (e) {
        console.warn('[storage] list falhou — usando local', e)
        return local.list(shared)
      }
    }
  }

  console.info('[storage] Supabase conectado — dados da equipe sincronizados na nuvem.')
}
