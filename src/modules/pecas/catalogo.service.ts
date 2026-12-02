import "server-only";

import { Prisma, type Linha } from "@prisma/client";
import { precoVigente, promocaoValendo } from "./promocao";
import { prisma } from "@/lib/prisma";
import { calcularCusto, calcularMargem, pecasComDividaAberta } from "./peca.service";
import { urlAssinada, urlsAssinadas } from "@/lib/storage";

/*
 * Catálogo e insumos, portados de `viewCatalogo` e `viewInsumos`.
 *
 * Uma diferença deliberada de implementação, invisível na tela: o app antigo
 * guardava `produto.estoque` como número gravado E mantinha um registro de
 * movimentos ao lado. Aqui o saldo é SEMPRE a soma dos movimentos (regra 2.4
 * da documentação: "estoque só se mexe por movimento"). O número que aparece
 * é o mesmo; o que muda é que não existem duas verdades para divergirem.
 */

const dec = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));

/** Os 7 filtros do catálogo, na ordem do app antigo. */
export const FILTROS_PECA = [
  ["todos", "Todas"],
  ["acabando", "Acabando"],
  ["zerado", "Zeradas"],
  ["nunca", "Nunca compradas"],
  ["parada", "Sem venda"],
  ["devendo", "A acertar"],
  ["semfoto", "Sem foto"],
  ["promocao", "Em promoção"],
] as const;

export type FiltroPeca = (typeof FILTROS_PECA)[number][0];

/** "Nunca comprada" e "A acertar" são financeiro: vendedor não vê. */
export function filtrosVisiveis(veFinanceiro: boolean) {
  return FILTROS_PECA.filter((c) => veFinanceiro || (c[0] !== "devendo" && c[0] !== "nunca"));
}

export type LinhaCatalogo = {
  id: string;
  sku: string;
  nome: string;
  categoria: string;
  tamanho: string | null;
  linha: Linha;
  saldo: number;
  minimo: number;
  /** nunca entrou uma unidade sequer — diferente de "acabou" */
  nuncaComprada: boolean;
  reservada: number;
  foto: string | null;
  fornecedor: string | null;
  codigoFornecedor: number | null;
  precoTabela: number | null;
  /** Só quando a promoção está VALENDO (menor que o de tabela e dentro da data). */
  precoPromocional: number | null;
  promocaoAte: Date | null;
  /** O preço que de fato vai para a venda. */
  precoVigente: number | null;
  /** só para quem vê financeiro */
  custo?: number | null;
  margem?: number | null;
  aPagar?: boolean;
};

const SELECAO = {
  id: true,
  sku: true,
  nome: true,
  categoria: true,
  tamanho: true,
  linha: true,
  minimo: true,
  precoTabela: true,
  precoPromocional: true,
  promocaoAte: true,
  totalRecebido: true,
  codigoFornecedor: true,
  custo: true,
  fornecedor: { select: { id: true, nome: true } },
  imagens: { where: { principal: true }, take: 1, select: { pathThumb: true } },
  movimentos: { select: { delta: true, motivo: true } },
} satisfies Prisma.PecaSelect;

export async function listarCatalogo(opcoes: {
  busca?: string;
  filtro?: FiltroPeca;
  fornecedorId?: string;
  categoria?: string;
  material?: string;
  linha?: Linha;
  veFinanceiro: boolean;
}) {
  const { busca, filtro = "todos", fornecedorId, categoria, material, linha, veFinanceiro } = opcoes;

  const q = busca?.trim();
  /* O código do fornecedor é o número da etiqueta dele; vira o custo (código ×
     fator), então só quem vê dinheiro procura por ele. "39,90" e "39.90" valem. */
  const codigo = veFinanceiro && q && /^\d+([.,]\d{1,2})?$/.test(q) ? q.replace(",", ".") : null;
  const where: Prisma.PecaWhereInput = {
    tipo: "PECA",
    arquivada: false,
    ...(linha ? { linha } : {}),
    ...(categoria ? { categoria } : {}),
    // Material só existe na semijoia: "sem material" é a semijoia que ficou sem.
    ...(material === "__sem" ? { material: null, linha: "SEMIJOIA" as const } : material ? { material } : {}),
    ...(fornecedorId === "__sem"
      ? { fornecedorId: null }
      : fornecedorId
        ? { fornecedorId }
        : {}),
    ...(q
      ? {
          OR: [
            { nome: { contains: q, mode: "insensitive" } },
            { sku: { contains: q, mode: "insensitive" } },
            { categoria: { contains: q, mode: "insensitive" } },
            { material: { contains: q, mode: "insensitive" } },
            { tamanho: { contains: q, mode: "insensitive" } },
            { fornecedor: { nome: { contains: q, mode: "insensitive" } } },
            ...(codigo ? [{ codigoFornecedor: codigo }] : []),
          ],
        }
      : {}),
  };

  const [pecas, totalCatalogo, reservas, comVenda, devendo] = await Promise.all([
    prisma.peca.findMany({ where, select: SELECAO, orderBy: { nome: "asc" } }),
    prisma.peca.count({ where: { tipo: "PECA", arquivada: false } }),
    /*
     * Reservadas: em orçamento aberto E DENTRO DA VALIDADE.
     *
     * O `validoAte` faltava aqui, e o efeito era acumulativo: um orçamento de
     * três meses atrás, vencido havia muito, continuava segurando peça no
     * catálogo para sempre. A documentação é explícita — "orçamento vencido,
     * recusado, aprovado ou substituído deixa de reservar".
     */
    prisma.itemOrcamento.groupBy({
      by: ["pecaId"],
      where: { orcamento: { status: "ABERTO", validoAte: { gte: new Date() } } },
      _sum: { quantidade: true },
    }),
    // Quem já vendeu alguma vez — alimenta o filtro "Sem venda".
    prisma.itemVenda.groupBy({
      by: ["pecaId"],
      where: { venda: { status: { not: "CANCELADA" } } },
      _count: true,
    }),
    // Só quem vê dinheiro precisa saber o que se deve: a consulta nem roda para os outros.
    veFinanceiro ? pecasComDividaAberta() : Promise.resolve(new Set<string>()),
  ]);

  const porReserva = new Map(reservas.map((r) => [r.pecaId, r._sum.quantidade ?? 0]));
  const vendeu = new Set(comVenda.map((v) => v.pecaId));

  let linhas: LinhaCatalogo[] = pecas.map((p) => {
    const saldo = p.movimentos.reduce((s, m) => s + m.delta, 0);
    // "Nunca comprada" = total recebido zero (documentação, seção 15). É
    // diferente de "acabou": a primeira nunca chegou.
    const nuncaComprada = p.totalRecebido === 0;
    const custo = dec(p.custo);
    const preco = dec(p.precoTabela);
    // A regra (menor que o de tabela e dentro da data) mora em promocao.ts.
    const valendo = promocaoValendo(p);
    const promo = valendo ? dec(p.precoPromocional) : null;
    const vigente = precoVigente(p);

    const base: LinhaCatalogo = {
      id: p.id,
      sku: p.sku,
      nome: p.nome,
      categoria: p.categoria,
      tamanho: p.tamanho,
      linha: p.linha,
      saldo,
      minimo: p.minimo,
      nuncaComprada,
      reservada: porReserva.get(p.id) ?? 0,
      foto: p.imagens[0]?.pathThumb ?? null,
      fornecedor: p.fornecedor?.nome ?? null,
      codigoFornecedor: veFinanceiro ? dec(p.codigoFornecedor) : null,
      precoTabela: preco,
      precoPromocional: promo,
      promocaoAte: valendo ? p.promocaoAte : null,
      precoVigente: vigente,
    };

    // Os campos de dinheiro só existem no objeto de quem pode vê-los.
    if (!veFinanceiro) return base;
    return { ...base, custo, margem: calcularMargem(custo, vigente), aPagar: devendo.has(p.id) };
  });

  // Os mesmos sete filtros, com o mesmo significado.
  if (filtro === "acabando")
    linhas = linhas.filter((p) => !p.nuncaComprada && p.saldo > 0 && p.saldo <= p.minimo);
  else if (filtro === "zerado") linhas = linhas.filter((p) => !p.nuncaComprada && p.saldo <= 0);
  else if (filtro === "nunca") linhas = linhas.filter((p) => p.nuncaComprada);
  else if (filtro === "parada") linhas = linhas.filter((p) => !vendeu.has(p.id));
  else if (filtro === "devendo") linhas = linhas.filter((p) => p.aPagar === true);
  else if (filtro === "semfoto") linhas = linhas.filter((p) => !p.foto);
  else if (filtro === "promocao") linhas = linhas.filter((p) => p.precoPromocional !== null);

  /*
   * As URLs são assinadas por ÚLTIMO, depois dos filtros.
   *
   * Assinar antes gastaria assinatura para peça que vai ser descartada — e o
   * catálogo filtrado costuma mostrar 5 de 200. Uma chamada em lote, para o
   * que sobrou, no fim.
   *
   * O banco guarda o CAMINHO e a tela recebe a URL: guardar a URL seria
   * guardar algo que vence em uma hora.
   */
  const assinadas = await urlsAssinadas(linhas.map((l) => l.foto));
  linhas = linhas.map((l) => ({ ...l, foto: l.foto ? (assinadas.get(l.foto) ?? null) : null }));

  return { linhas, totalCatalogo };
}

/**
 * O saldo de um punhado de peças, em uma viagem só.
 *
 * Existe para a conversão do orçamento em venda: a tela precisa mostrar o
 * estoque de cada peça da proposta, e o orçamento não guarda isso — de
 * propósito, porque entre orçar e fechar pode ter entrado ou saído mercadoria.
 * O saldo mostrado tem de ser o de AGORA, não o de quando se orçou.
 */
export async function saldoDasPecas(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const linhas = await prisma.movimentoEstoque.groupBy({
    by: ["pecaId"],
    where: { pecaId: { in: ids } },
    _sum: { delta: true },
  });
  return new Map(linhas.map((l) => [l.pecaId, l._sum.delta ?? 0]));
}

/** Os 4 (ou 3) indicadores do topo, conforme a permissão. */
export async function indicadoresCatalogo(veFinanceiro: boolean) {
  const pecas = await prisma.peca.findMany({
    where: { tipo: "PECA", arquivada: false },
    select: { custo: true, precoTabela: true, movimentos: { select: { delta: true } } },
  });

  const saldos = pecas.map((p) => ({
    saldo: p.movimentos.reduce((s, m) => s + m.delta, 0),
    custo: dec(p.custo) ?? 0,
    preco: dec(p.precoTabela) ?? 0,
  }));

  if (!veFinanceiro) {
    return {
      veFinanceiro: false as const,
      modelos: pecas.length,
      unidades: saldos.reduce((s, p) => s + Math.max(0, p.saldo), 0),
      zeradas: saldos.filter((p) => p.saldo <= 0).length,
    };
  }

  const mes0 = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const [contas, comprasMes] = await Promise.all([
    prisma.conta.aggregate({
      where: { tipo: "PAGAR", status: "ABERTA", fornecedorId: { not: null } },
      _sum: { valor: true },
      _count: true,
    }),
    prisma.compra.aggregate({ where: { data: { gte: mes0 } }, _sum: { total: true } }),
  ]);

  const aCusto = saldos.reduce((s, p) => s + p.custo * Math.max(0, p.saldo), 0);
  const aVenda = saldos.reduce((s, p) => s + p.preco * Math.max(0, p.saldo), 0);

  return {
    veFinanceiro: true as const,
    aCusto,
    aVenda,
    margemPotencial: aVenda - aCusto,
    devoFornecedor: Number(contas._sum.valor ?? 0),
    parcelasAbertas: contas._count,
    comprasMes: Number(comprasMes._sum.total ?? 0),
  };
}

/** Fornecedores e categorias que REALMENTE têm peça, com a contagem. */
export async function opcoesDeFiltro() {
  const [porFornecedor, porCategoria, semFornecedor, porMaterial, semMaterial] = await Promise.all([
    prisma.peca.groupBy({
      by: ["fornecedorId"],
      where: { tipo: "PECA", arquivada: false, fornecedorId: { not: null } },
      _count: true,
    }),
    prisma.peca.groupBy({
      by: ["categoria"],
      where: { tipo: "PECA", arquivada: false },
      _count: true,
    }),
    prisma.peca.count({ where: { tipo: "PECA", arquivada: false, fornecedorId: null } }),
    prisma.peca.groupBy({
      by: ["material"],
      where: { tipo: "PECA", arquivada: false, material: { not: null } },
      _count: true,
    }),
    prisma.peca.count({ where: { tipo: "PECA", arquivada: false, linha: "SEMIJOIA", material: null } }),
  ]);

  const nomes = await prisma.fornecedor.findMany({
    where: { id: { in: porFornecedor.map((f) => f.fornecedorId!).filter(Boolean) } },
    select: { id: true, nome: true },
  });
  const mapa = new Map(nomes.map((n) => [n.id, n.nome]));

  return {
    fornecedores: porFornecedor
      .map((f) => ({ id: f.fornecedorId!, nome: mapa.get(f.fornecedorId!) ?? "?", qtd: f._count }))
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")),
    semFornecedor,
    // "Sem categoria" (vazio) não vira opção: o filtro por categoria vazia não filtraria nada.
    categorias: porCategoria
      .filter((c) => c.categoria !== "")
      .map((c) => ({ nome: c.categoria, qtd: c._count }))
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")),
    materiais: porMaterial
      .flatMap((m) => (m.material ? [{ nome: m.material, qtd: m._count }] : []))
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")),
    semMaterial,
  };
}

/* ══════════════════════════ INSUMOS ══════════════════════════ */

export type LinhaInsumo = {
  id: string;
  nome: string;
  unidade: string;
  saldo: number;
  minimo: number;
  custo: number | null;
};

/** Plural bobo evitado: "1 un." e "12 un." usam a mesma palavra. */
export function unidadeDe(u: string | null, singular = false): string {
  const base = (u ?? "un").trim() || "un";
  return singular ? base.replace(/s$/, "") : base;
}

export async function listarInsumos(busca?: string) {
  const q = busca?.trim();
  const insumos = await prisma.peca.findMany({
    where: {
      tipo: "INSUMO",
      arquivada: false,
      ...(q ? { nome: { contains: q, mode: "insensitive" } } : {}),
    },
    select: {
      id: true,
      nome: true,
      unidade: true,
      minimo: true,
      custo: true,
      movimentos: { select: { delta: true } },
    },
    orderBy: { nome: "asc" },
  });

  return insumos.map<LinhaInsumo>((i) => ({
    id: i.id,
    nome: i.nome,
    unidade: unidadeDe(i.unidade),
    saldo: i.movimentos.reduce((s, m) => s + m.delta, 0),
    minimo: i.minimo,
    custo: dec(i.custo),
  }));
}

export async function indicadoresInsumos() {
  const linhas = await listarInsumos();
  return {
    total: linhas.length,
    valor: linhas.reduce((s, i) => s + (i.custo ?? 0) * Math.max(0, i.saldo), 0),
    acabando: linhas.filter((i) => i.saldo <= i.minimo).length,
  };
}

export { calcularCusto };

/* ══════════════════════════ FICHA DA PEÇA ══════════════════════════ */

export type MovimentoLinha = {
  id: string;
  delta: number;
  motivo: string;
  observacao: string | null;
  quando: Date;
  /** saldo acumulado DEPOIS deste movimento */
  saldoApos: number;
};

export const ROTULO_MOTIVO: Record<string, string> = {
  COMPRA: "Compra",
  VENDA: "Venda",
  DEVOLUCAO: "Devolução",
  AJUSTE: "Ajuste",
  INVENTARIO: "Inventário",
  PERDA: "Perda",
  ENVASE: "Envase de decant",
};

/**
 * Ficha completa de uma peça ou insumo.
 * Devolve `null` quando não existe — quem chama decide se é 404.
 */
export async function fichaPeca(id: string, veFinanceiro: boolean) {
  const p = await prisma.peca.findUnique({
    where: { id },
    select: {
      id: true,
      sku: true,
      tipo: true,
      nome: true,
      categoria: true,
      tamanho: true,
      unidade: true,
      linha: true,
      volumeMl: true,
      material: true,
      // Decant aponta para o perfume; o perfume lista os decants dele (para o "Envasar").
      perfume: { select: { id: true, nome: true } },
      decants: {
        where: { arquivada: false },
        orderBy: { volumeMl: "asc" },
        select: { id: true, sku: true, nome: true, volumeMl: true, tamanho: true },
      },
      minimo: true,
      precoTabela: true,
      precoPromocional: true,
  promocaoAte: true,
      codigoFornecedor: true,
      fator: true,
      custo: true,
      totalRecebido: true,
      ultimaSerie: true,
      criadoEm: true,
      fornecedor: { select: { id: true, nome: true } },
      // A capa primeiro: a ficha e o editor de fotos mostram nessa ordem.
      imagens: { orderBy: [{ principal: "desc" }, { criadoEm: "asc" }], select: { id: true, pathMedia: true, principal: true } },
      movimentos: { orderBy: { data: "asc" }, select: { id: true, delta: true, motivo: true, observacao: true, data: true } },
    },
  });
  if (!p) return null;

  // Saldo acumulado: caminha do mais antigo para o mais novo somando.
  let acumulado = 0;
  const historico: MovimentoLinha[] = p.movimentos.map((m) => {
    acumulado += m.delta;
    return {
      id: m.id,
      delta: m.delta,
      motivo: m.motivo,
      observacao: m.observacao,
      quando: m.data,
      saldoApos: acumulado,
    };
  });
  historico.reverse(); // na tela, o mais recente em cima

  const [reservada, vendidas] = await Promise.all([
    // Mesma regra da lista: aberto E dentro da validade.
    prisma.itemOrcamento.aggregate({
      where: { pecaId: id, orcamento: { status: "ABERTO", validoAte: { gte: new Date() } } },
      _sum: { quantidade: true },
    }),
    prisma.itemVenda.aggregate({
      where: { pecaId: id, venda: { status: { not: "CANCELADA" } } },
      _sum: { quantidade: true },
    }),
  ]);

  const custo = dec(p.custo);
  const preco = dec(p.precoTabela);

  return {
    id: p.id,
    sku: p.sku,
    tipo: p.tipo,
    nome: p.nome,
    categoria: p.categoria,
    tamanho: p.tamanho,
    unidade: unidadeDe(p.unidade),
    linha: p.linha,
    volumeMl: p.volumeMl,
    material: p.material,
    perfume: p.perfume,
    decants: p.decants,
    minimo: p.minimo,
    precoTabela: preco,
    precoPromocional: dec(p.precoPromocional),
    promocaoAte: p.promocaoAte,
    promocaoValendo: promocaoValendo(p),
    fornecedor: p.fornecedor,
    /* Assinadas aqui: a ficha mostra a imagem média, e o caminho cru do
       bucket não é endereço que o navegador saiba abrir. */
    imagens: await Promise.all(
      p.imagens.map(async (i) => ({ ...i, url: await urlAssinada(i.pathMedia) })),
    ),
    criadoEm: p.criadoEm,
    ultimaSerie: p.ultimaSerie,
    saldo: acumulado,
    // Quantas já ENTRARAM desde sempre — a documentação pede esse número no
    // cartão de estoque, e é ele que separa "acabou" de "nunca chegou".
    totalRecebido: p.totalRecebido,
    reservada: reservada._sum.quantidade ?? 0,
    vendidas: vendidas._sum.quantidade ?? 0,
    historico,
    // Dinheiro só entra no objeto de quem pode ver.
    ...(veFinanceiro
      ? {
          codigoFornecedor: dec(p.codigoFornecedor),
          fator: dec(p.fator),
          custo,
          margem: calcularMargem(custo, preco),
          aPagar: (await pecasComDividaAberta([p.id])).has(p.id),
          valorEmEstoque: (custo ?? 0) * Math.max(0, acumulado),
        }
      : {}),
  };
}

export type Ficha = NonNullable<Awaited<ReturnType<typeof fichaPeca>>>;
