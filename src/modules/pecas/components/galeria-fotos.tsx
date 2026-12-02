"use client";

import { StarIcon, TrashIcon } from "@phosphor-icons/react/ssr";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { MAX_FOTOS } from "../peca.schema";
import { SeletorFoto, type FotoEscolhida } from "./seletor-foto";

/*
 * AS FOTOS DO PRODUTO, até 3 (João, 02/12: "até 3 fotos no catálogo"). A
 * primeira é a CAPA: é a que a lista, a venda, o PDV e a etiqueta mostram; o
 * catálogo das clientes passa as três.
 *
 * Cada foto nova passa pelo mesmo recorte de sempre (`SeletorFoto`): sai
 * quadrada e leve. Ele recebe `valor={null}`, então depois de "Usar esta foto"
 * volta a ser o botão de adicionar, pronto para a próxima.
 */

export type FotoDaGaleria =
  | { chave: string; tipo: "existente"; id: string; url: string }
  | { chave: string; tipo: "nova"; foto: FotoEscolhida };

let seq = 0;
export const fotoNova = (foto: FotoEscolhida): FotoDaGaleria => ({ chave: `nova-${++seq}`, tipo: "nova", foto });

const urlDe = (f: FotoDaGaleria) => (f.tipo === "existente" ? f.url : f.foto.previa);

export function GaleriaFotos({
  fotos,
  aoMudar,
  erro,
}: {
  fotos: FotoDaGaleria[];
  aoMudar: (f: FotoDaGaleria[]) => void;
  erro?: string;
}) {
  const virarCapa = (chave: string) => {
    const alvo = fotos.find((f) => f.chave === chave);
    if (alvo) aoMudar([alvo, ...fotos.filter((f) => f.chave !== chave)]);
  };
  const tirar = (chave: string) => aoMudar(fotos.filter((f) => f.chave !== chave));

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between">
        <Label>Fotos</Label>
        <span className="text-xs text-muted-foreground">
          {fotos.length} de {MAX_FOTOS} · a primeira é a capa
        </span>
      </div>

      {fotos.length > 0 && (
        <ul className="grid grid-cols-3 gap-2">
          {fotos.map((f, i) => (
            <li key={f.chave} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={urlDe(f)}
                alt={i === 0 ? "Foto de capa" : `Foto ${i + 1}`}
                className={cn(
                  "aspect-square w-full rounded-lg border object-cover",
                  i === 0 && "ring-2 ring-(--ll-accent) ring-offset-1",
                )}
              />
              {i === 0 && (
                <span className="absolute top-1 left-1 rounded-full bg-(--ll-brand) px-1.5 py-0.5 text-[10px] font-bold text-(--ll-accent-ink)">
                  Capa
                </span>
              )}
              <div className="mt-1 flex justify-center gap-1">
                {i > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    onClick={() => virarCapa(f.chave)}
                    aria-label={`Usar a foto ${i + 1} como capa`}
                    title="Usar como capa"
                  >
                    <StarIcon className="size-4" aria-hidden />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 text-muted-foreground"
                  onClick={() => tirar(f.chave)}
                  aria-label={i === 0 ? "Tirar a foto de capa" : `Tirar a foto ${i + 1}`}
                  title="Tirar foto"
                >
                  <TrashIcon className="size-4" aria-hidden />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {fotos.length < MAX_FOTOS ? (
        <SeletorFoto valor={null} aoMudar={(f) => f && aoMudar([...fotos, fotoNova(f)])} obrigatoria={false} erro={erro} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">Já tem {MAX_FOTOS} fotos. Para trocar uma, tire-a primeiro.</p>
          {erro && <p className="text-sm text-destructive">{erro}</p>}
        </>
      )}
    </div>
  );
}
