/** Guarda como estava cada coisa antes de o terminal mexer, para o "Desfazer". */
import deepEqual from 'deep-equal';

import { database as db } from '../common/database';
import * as models from '../models';
import type { BaseModel } from '../models';

interface Entry {
  before: BaseModel | null;
  after: BaseModel | null;
}

/** Enviar uma rota com script regrava o ambiente sem mudar nada, então a data não serve para comparar. */
const sameContent = (a: BaseModel, b: BaseModel) => deepEqual({ ...a, modified: 0 }, { ...b, modified: 0 });

export class Journal {
  private entries = new Map<string, Entry>();

  get size() {
    return this.entries.size;
  }

  private record(id: string, before: BaseModel | null, after: BaseModel | null) {
    const first = this.entries.get(id);
    this.entries.set(id, { before: first ? first.before : before, after });
  }

  async create<T extends BaseModel>(type: string, patch: Partial<T>): Promise<T> {
    const doc = await db.docCreate<T>(type, patch as any);
    this.record(doc._id, null, doc);
    return doc;
  }

  /** Registra algo que outra parte do app acabou de criar. */
  adopt(doc: BaseModel) {
    this.record(doc._id, null, doc);
  }

  async update<T extends BaseModel>(doc: T, patch: Partial<T>): Promise<T> {
    const after = await db.docUpdate<T>(doc, patch as any);
    this.record(doc._id, doc, after);
    return after;
  }

  async duplicate<T extends BaseModel>(doc: T, patch: Partial<T>): Promise<T> {
    const copy = await db.duplicate<T>(doc, patch as any);
    (await db.withDescendants(copy)).forEach(d => this.record(d._id, null, d));
    return copy;
  }

  /** Anota o que outra parte do app criou, mudou ou apagou dentro de `root` enquanto `work` rodava. */
  async track<T>(root: BaseModel, work: () => Promise<T>): Promise<T> {
    const look = async () => new Map((await db.withDescendants(root)).map(d => [d._id, structuredClone(d)]));
    const before = await look();
    try {
      return await work();
    } finally {
      // Uma parte do app que falhou no meio pode ter deixado as mudanças represadas.
      await db.flushChanges();
      const after = await look();
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const [a, b] = [before.get(id) || null, after.get(id) || null];
        if (!a || !b || !sameContent(a, b)) {
          this.record(id, a, b);
        }
      }
    }
  }

  async remove(doc: BaseModel) {
    const all = await db.withDescendants(doc);
    await db.remove(doc);
    all.forEach(d => this.record(d._id, d, null));
  }

  /** Volta tudo. O que o usuário mudou depois fica como ele deixou; devolve quantos ficaram. */
  async undo(): Promise<number> {
    let kept = 0;
    const created: BaseModel[] = [];
    for (const { before, after } of this.entries.values()) {
      const type = (before || after)?.type;
      if (!type) {
        continue;
      }
      const now = await db.get<BaseModel>(type, (before || after)!._id);
      if (before && after) {
        if (!now || !sameContent(now, after)) {
          kept++;
        } else {
          await db.update(before);
        }
      } else if (before && !now) {
        await db.insert(before);
      } else if (after && now) {
        if (sameContent(now, after)) {
          created.push(now);
        } else {
          kept++;
        }
      }
    }
    // As criadas saem por último, de dentro para fora. Pasta que ganhou algo do usuário fica.
    const ids = new Set(created.map(d => d._id));
    const own = new Set([models.requestMeta.type, models.requestGroupMeta.type, models.response.type, models.requestVersion.type, models.workspaceMeta.type, models.cookieJar.type, models.runnerTestResult.type]);
    for (const doc of created) {
      const inside = await db.withDescendants(doc);
      if (inside.some(d => !ids.has(d._id) && !own.has(d.type))) {
        kept++;
      } else {
        await db.remove(doc);
      }
    }
    this.entries.clear();
    return kept;
  }
}
