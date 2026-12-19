import { describe, expect, it } from 'vitest';

import { parseCurl } from './curl';
import { HIDDEN, maskBody, maskUrl, maskValue } from './secrets';

describe('parseCurl', () => {
  it('lê o "Copiar como cURL" do navegador', () => {
    const r = parseCurl(`curl 'https://api.exemplo.com/v1/alunos?pagina=2&nome=Jo%C3%A3o' \\
  -H 'authorization: Bearer abc.def' \\
  -H 'content-type: application/json' \\
  -H 'sec-ch-ua: "Chrome"' \\
  --data-raw '{"email":"ana@x.com","filtro":"a=b&c=d"}' \\
  --compressed`);
    expect(r).toMatchObject({
      method: 'POST',
      url: 'https://api.exemplo.com/v1/alunos',
      parameters: [{ name: 'pagina', value: '2' }, { name: 'nome', value: 'João' }],
      headers: [{ name: 'content-type', value: 'application/json' }],
      authentication: { type: 'bearer', token: 'abc.def' },
      body: { mimeType: 'application/json', text: '{"email":"ana@x.com","filtro":"a=b&c=d"}' },
    });
  });

  it('não confunde o valor de opções com a URL', () => {
    const r = parseCurl('curl -sSL -A "Meu App" -o saida.json --max-time 10 -XDELETE localhost:3000/itens/1');
    expect(r).toMatchObject({ method: 'DELETE', url: 'http://localhost:3000/itens/1', headers: [{ name: 'User-Agent', value: 'Meu App' }] });
  });

  it('lê formulários, -G, -u, arquivos e $\'…\'', () => {
    expect(parseCurl("curl -u ana:s:1 -d 'a=1' -d 'b=x+y' http://h.com/f")).toMatchObject({
      method: 'POST',
      authentication: { type: 'basic', username: 'ana', password: 's:1' },
      body: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'a', value: '1' }, { name: 'b', value: 'x y' }] },
    });
    expect(parseCurl('curl -G --data-urlencode "q=a b&c" http://h.com/f')).toMatchObject({ method: 'GET', parameters: [{ name: 'q', value: 'a b&c' }], body: {} });
    expect(parseCurl('curl -F foto=@/tmp/a.png -F nome=ana http://h.com/f').body.params).toEqual([
      { name: 'foto', value: '', fileName: '/tmp/a.png', type: 'file' }, { name: 'nome', value: 'ana' },
    ]);
    expect(parseCurl("curl http://h.com/f -H 'Content-Type: text/plain' --data-raw $'linha\\n\\'x\\' \\u00e9'").body.text).toBe("linha\n'x' é");
    expect(parseCurl('curl http://h.com/f -d @corpo.json').warnings).toHaveLength(1);
  });

  it('recusa o que não é um cURL inteiro', () => {
    expect(() => parseCurl('wget http://h.com')).toThrow('começar com curl');
    expect(() => parseCurl("curl 'http://h.com")).toThrow('aspas');
    expect(() => parseCurl('curl -X GET')).toThrow('URL');
  });
});

describe('segredos', () => {
  it('esconde valores e preserva templates', () => {
    expect(maskValue('Authorization', 'Bearer abc')).toBe(HIDDEN);
    expect(maskValue('X-Api-Key', '{{ _.chave }}')).toBe('{{ _.chave }}');
    expect(maskValue('qualquer', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc')).toBe(HIDDEN);
    expect(maskUrl('https://ana:123@x.com/a?token=abc&pagina=2')).toBe(`https://${HIDDEN}@x.com/a?token=${HIDDEN}&pagina=2`);
    expect(maskBody('{"login":{"email":"a@b.c","senha":"123"}}')).toBe(`{"login":{"email":"a@b.c","senha":"${HIDDEN}"}}`);
    expect(maskBody('{"id": {{ _.id }}, "password": "123"}')).toBe(`{"id": {{ _.id }}, "password": "${HIDDEN}"}`);
  });
});
