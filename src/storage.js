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
// ─────────────────────────────────────────────────────────────

const URL = import.meta.env.VITE_SUPABASE_URL
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY
const TABLE = import.meta.env.VITE_SUPABASE_TABLE || 'agenda_store'

export async function initStorageBackend () {
  // `local` = o polyfill de localStorage já instalado pelo index.html.
  const local = window.storage

  if (!URL || !KEY) {
    console.info('[storage] Supabase não configurado — usando localStorage (somente este dispositivo).')
    return
  }

  // import dinâmico: só baixa o SDK do Supabase se ele for realmente usado.
  const { createClient } = await import('@supabase/supabase-js')
  const supabase = createClient(URL, KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' }
  })

  // ── Login com a conta Google da FLOOW (Supabase Auth) ──
  // O banco só libera os dados para quem está logado E cadastrado na tabela "equipe".
  window.floowAuth = {
    async sessao () {
      const { data } = await supabase.auth.getSession()
      return data.session || null
    },
    async email () {
      const s = await this.sessao()
      return s && s.user && s.user.email ? String(s.user.email).toLowerCase() : ''
    },
    async token () {
      const s = await this.sessao()
      return s ? s.access_token : ''
    },
    // login vencido (aba aberta muito tempo): pede um token novo ao Supabase
    async tokenNovo () {
      try {
        const { data } = await supabase.auth.refreshSession()
        return (data && data.session && data.session.access_token) || ''
      } catch (e) { return '' }
    },
    async entrarGoogle () {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: location.origin + location.pathname,
          queryParams: { hd: 'floowdigital.com', prompt: 'select_account' }
        }
      })
      if (error) throw new Error(error.message)
    },
    async sair () { await supabase.auth.signOut() },
    // papel no banco: admin | cs | operacao | null (fora da equipe)
    async papel () {
      const { data, error } = await supabase.rpc('floow_papel')
      if (error) throw new Error(error.message)
      return data || null
    },
    // Config → Usuários: espelha a lista no banco (quem pode entrar e com qual papel)
    async salvarEquipe (lista) {
      const linhas = lista.filter(u => u.email).map(u => ({
        email: String(u.email).trim().toLowerCase(), nome: u.nome || null, papel: u.papel, ativo: true,
        atualizado_em: new Date().toISOString()
      }))
      if (linhas.length) {
        const { error } = await supabase.from('equipe').upsert(linhas, { onConflict: 'email' })
        if (error) throw new Error(error.message)
      }
      const emails = linhas.map(l => l.email)
      const { data: todos, error: e2 } = await supabase.from('equipe').select('email').eq('ativo', true)
      if (e2) throw new Error(e2.message)
      const sair = (todos || []).map(r => r.email).filter(e => !emails.includes(e))
      if (sair.length) {
        const { error: e3 } = await supabase.from('equipe').update({ ativo: false }).in('email', sair)
        if (e3) throw new Error(e3.message)
      }
    }
  }
  // tira o ?code=… da barra de endereço depois do login
  supabase.auth.getSession().finally(() => {
    if (/[?&]code=/.test(location.search)) {
      const u = new URLSearchParams(location.search); u.delete('code')
      history.replaceState(null, '', location.pathname + (u.toString() ? '?' + u : '') + location.hash)
    }
  })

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

  // funções do banco (ex.: cópias de segurança) — usadas pela aba Config
  window.floowRpc = async (fn, args) => {
    const { data, error } = await supabase.rpc(fn, args || {})
    if (error) throw new Error(error.message)
    return data
  }

  console.info('[storage] Supabase conectado — dados da equipe sincronizados na nuvem.')
}
