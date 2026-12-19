/** Guarda como estava cada coisa antes do assistente mexer, para o "Desfazer". */
import { database as db } from '../common/database';
import * as models from '../models';
import type { BaseModel } from '../models';

interface Entry {
  before: BaseModel | null;
  after: BaseModel | null;
}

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
        if (!now || now.modified !== after.modified) {
          kept++;
        } else {
          await db.update(before);
        }
      } else if (before && !now) {
        await db.insert(before);
      } else if (after && now) {
        created.push(now);
      }
    }
    // As criadas saem por último, de dentro para fora. Pasta que ganhou algo do usuário fica.
    const ids = new Set(created.map(d => d._id));
    const own = new Set([models.requestMeta.type, models.requestGroupMeta.type, models.response.type, models.requestVersion.type]);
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
