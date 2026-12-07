import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { AuthError, ForbiddenError, ValidationError } from '../src/errors.ts';
import {
  hashPassword,
  signAuthToken,
  verifyAuthToken,
  verifyPassword,
} from '../src/security.ts';
import { Roles } from '../src/types.ts';
import {
  addMonthsIso,
  assertIsoDate,
  isValidCnpj,
  isValidCpf,
} from '../src/validators.ts';

describe('Validadores, Segurança, RBAC e Auditoria (F1–F3)', () => {
  it('valida dígitos verificadores de CPF e CNPJ corretamente', () => {
    assert.equal(isValidCpf('529.982.247-25'), true);
    assert.equal(isValidCpf('52998224726'), false);
    assert.equal(isValidCpf('11111111111'), false);

    assert.equal(isValidCnpj('11.222.333/0001-81'), true);
    assert.equal(isValidCnpj('11222333000182'), false);
    assert.equal(isValidCnpj('00000000000000'), false);
  });

  it('valida datas ISO e calcula soma de meses preservando fim de mês', () => {
    assert.equal(assertIsoDate('2026-12-05', 'd'), '2026-12-05');
    assert.throws(() => assertIsoDate('2026-02-30', 'd'), ValidationError);
    assert.equal(addMonthsIso('2026-01-31', 1), '2026-02-28');
    assert.equal(addMonthsIso('2027-03-17', 6), '2027-09-17');
  });

  it('faz hash scrypt e autentica tokens HMAC-SHA256 com proteção contra adulteração', () => {
    const hash = hashPassword('Segredo@123');
    assert.equal(verifyPassword('Segredo@123', hash), true);
    assert.equal(verifyPassword('Errada@123', hash), false);

    const token = signAuthToken(
      {
        id: 1,
        name: 'Teste',
        email: 'teste@voyagecore.local',
        role: Roles.ADMIN,
        max_discount_pct: 100,
        commission_rate_pct: 0,
        active: 1,
      },
      60,
    );
    const decoded = verifyAuthToken(token);
    assert.equal(decoded.sub, 1);
    assert.equal(decoded.role, Roles.ADMIN);

    const tampered = `${token.slice(0, -2)}xx`;
    assert.throws(() => verifyAuthToken(tampered), AuthError);

    const expired = signAuthToken(
      {
        id: 1,
        name: 'Teste',
        email: 'teste@voyagecore.local',
        role: Roles.ADMIN,
        max_discount_pct: 100,
        commission_rate_pct: 0,
        active: 1,
      },
      -10,
    );
    assert.throws(() => verifyAuthToken(expired), AuthError);
  });

  it('aplica RBAC estrito na gestão de usuários e registra trilha de auditoria imutável', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const consultant = app.auth.createUser(
        { user: admin.user },
        {
          name: 'Consultor A',
          email: 'cons@voyagecore.local',
          password: TEST_DEMO_PASSWORD,
          role: Roles.CONSULTOR,
        },
      );
      assert.equal(consultant.max_discount_pct, 5);

      assert.throws(
        () =>
          app.auth.createUser(
            { user: consultant },
            {
              name: 'Invasor',
              email: 'x@voyagecore.local',
              password: TEST_DEMO_PASSWORD,
              role: Roles.ADMIN,
            },
          ),
        ForbiddenError,
      );

      const promoted = app.auth.updateUserRole({ user: admin.user }, consultant.id, {
        role: Roles.GERENTE,
      });
      assert.equal(promoted.role, Roles.GERENTE);
      assert.equal(promoted.max_discount_pct, 30);

      app.auth.updateUserRole({ user: admin.user }, consultant.id, { active: false });
      assert.throws(() => app.auth.login('cons@voyagecore.local', TEST_DEMO_PASSWORD), AuthError);

      const logs = app.auth.queryAuditLogs({ user: admin.user }, { entityType: 'user' });
      assert.ok(logs.length >= 3);
    } finally {
      app.close();
    }
  });
});
