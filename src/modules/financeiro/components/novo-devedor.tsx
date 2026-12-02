"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { HandCoinsIcon } from "@phosphor-icons/react/ssr";
import { toast } from "sonner";
import { EditorDeParcelas, useParcelamento } from "@/components/padrao/parcelamento";
import { Seletor } from "@/components/padrao/seletor";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { campoDaData, somaDias } from "@/lib/dia";
import { brl } from "@/lib/formato";
import { FormCliente } from "@/modules/pessoas/components/form-cliente";
import { clientesDoDevedorAction, registrarDevedorAction } from "../financeiro.actions";

/*
 * "ADICIONAR DEVEDOR" (João, 02/12): quem já devia à loja antes do sistema
 * entra aqui, com a data da dívida e o parcelamento combinado — igual à
 * venda, mas sem produto. Não é venda: não mexe no estoque nem no
 * faturamento. A entrada que ela já pagou só abate do total; não entra no
 * caixa de hoje (o dinheiro entrou antes). Decisões do João.
 *
 * As parcelas viram contas a receber ligadas à cliente: aparecem em
 * "A receber", no "Cobrar clientes" do Início e como "devendo" nos Cadastros.
 */

const paraNumero = (s: string) => Number(s.trim().replace(/\./g, "").replace(",", ".")) || 0;

export function NovoDevedor({
  podeCriarCliente = false,
  variante = "outline",
}: {
  podeCriarCliente?: boolean;
  variante?: "default" | "outline";
}) {
  const [aberto, setAberto] = useState(false);
  return (
    <Dialog open={aberto} onOpenChange={setAberto}>
      <DialogTrigger render={<Button variant={variante} />}>
        <HandCoinsIcon className="mr-1.5 size-4" aria-hidden />
        Adicionar devedor
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Adicionar devedor</DialogTitle>
          <DialogDescription>
            Para quem já devia antes do sistema. Não é venda: não mexe no estoque nem no faturamento.
          </DialogDescription>
        </DialogHeader>
        {/* Montado só com a janela aberta: cada abertura começa do zero. */}
        {aberto && <FormDevedor podeCriarCliente={podeCriarCliente} aoTerminar={() => setAberto(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function FormDevedor({ podeCriarCliente, aoTerminar }: { podeCriarCliente: boolean; aoTerminar: () => void }) {
  const router = useRouter();
  const hoje = campoDaData();
  const [clientes, setClientes] = useState<Array<{ id: string; nome: string }> | null>(null);
  const [clienteId, setClienteId] = useState("");
  const [descricao, setDescricao] = useState("Saldo anterior");
  const [dataDivida, setDataDivida] = useState(hoje);
  const [total, setTotal] = useState("");
  const [entrada, setEntrada] = useState("");
  const [aviso, setAviso] = useState<string | null>(null);
  const [salvando, salvar] = useTransition();

  // A lista vem uma vez, quando a janela abre (o formulário só monta aberto).
  useEffect(() => {
    let vivo = true;
    clientesDoDevedorAction().then((r) => {
      if (!vivo) return;
      setClientes(r.ok ? r.data : []);
      if (!r.ok) setAviso(r.error.message);
    });
    return () => {
      vivo = false;
    };
  }, []);

  const valorTotal = paraNumero(total);
  const valorEntrada = paraNumero(entrada);
  const saldo = Math.max(0, Math.round((valorTotal - valorEntrada) * 100) / 100);
  const parc = useParcelamento({
    total: saldo,
    parcelasIniciais: "1",
    primeiroInicial: campoDaData(somaDias(new Date(), 30)),
  });

  function enviar(e: React.FormEvent) {
    e.preventDefault();
    setAviso(null);
    if (saldo > 0 && !parc.confere) {
      setAviso("As parcelas não fecham com o saldo. Confira os valores.");
      return;
    }
    salvar(async () => {
      const r = await registrarDevedorAction({
        clienteId,
        descricao,
        dataDivida,
        total: valorTotal,
        entrada: valorEntrada,
        parcelas: parc.lista.map((p) => ({ vencimento: p.vencimento, valor: p.valor })),
      });
      if (!r.ok) {
        setAviso(r.error.message);
        return;
      }
      toast.success(
        `${r.data.cliente} entrou como devedora: ${r.data.parcelas} ${r.data.parcelas === 1 ? "parcela" : "parcelas"} a receber`,
      );
      aoTerminar();
      router.refresh();
    });
  }

  return (
    <form onSubmit={enviar} className="space-y-4">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="devedor-cliente">Quem deve</Label>
          {podeCriarCliente && (
            <FormCliente
              gatilho="link"
              rotulo="+ Novo cliente"
              aoSalvar={(c) => {
                setClientes((a) =>
                  [...(a ?? []).filter((x) => x.id !== c.id), c].sort((x, y) => x.nome.localeCompare(y.nome, "pt-BR")),
                );
                setClienteId(c.id);
              }}
            />
          )}
        </div>
        <Seletor
          id="devedor-cliente"
          className="h-10 w-full rounded-lg border bg-card px-3 text-sm"
          value={clienteId}
          onValueChange={setClienteId}
          opcoes={[{ value: "", label: "Escolha a cliente…" }, ...(clientes ?? []).map((c) => ({ value: c.id, label: c.nome }))]}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="devedor-descricao">Do que é</Label>
          <Input id="devedor-descricao" value={descricao} onChange={(e) => setDescricao(e.target.value)} className="text-base" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="devedor-data">Data da dívida</Label>
          <Input
            id="devedor-data"
            type="date"
            max={hoje}
            value={dataDivida}
            onChange={(e) => setDataDivida(e.target.value)}
            className="text-base"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="devedor-total">Valor total</Label>
          <Input
            id="devedor-total"
            inputMode="decimal"
            placeholder="ex.: 450,00"
            value={total}
            onChange={(e) => setTotal(e.target.value)}
            className="text-base"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="devedor-entrada">Entrada já paga (opcional)</Label>
          <Input
            id="devedor-entrada"
            inputMode="decimal"
            placeholder="ex.: 100,00"
            value={entrada}
            onChange={(e) => setEntrada(e.target.value)}
            className="text-base"
          />
          <p className="text-xs text-muted-foreground">Só abate do total: não entra no caixa de hoje.</p>
        </div>
      </div>

      <div className="flex items-baseline justify-between rounded-xl bg-(--ll-surface-2) px-3 py-2.5">
        <span className="text-sm text-muted-foreground">Fica a receber</span>
        <span className="text-lg font-bold tabular-nums text-(--ll-brand)">{brl(saldo)}</span>
      </div>

      {saldo > 0 && (
        <div className="space-y-3 rounded-xl border border-dashed p-3">
          <p className="text-sm font-semibold">Como ela vai pagar</p>
          <EditorDeParcelas p={parc} idBase="devedor" />
        </div>
      )}

      {aviso && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {aviso}
        </p>
      )}

      <Button type="submit" className="h-11 w-full" disabled={salvando || !clienteId || saldo <= 0}>
        {salvando ? "Salvando…" : `Adicionar devedor · ${brl(saldo)}`}
      </Button>
    </form>
  );
}
