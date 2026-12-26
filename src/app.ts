import type { DatabaseSync } from 'node:sqlite';
import { createDatabase } from './database.ts';
import { AuthService } from './modules/auth.service.ts';
import { BankingService } from './modules/banking.service.ts';
import { BookingsService } from './modules/bookings.service.ts';
import { CatalogService } from './modules/catalog.service.ts';
import { CrmService } from './modules/crm.service.ts';
import { FinanceService } from './modules/finance.service.ts';
import { OperationsService } from './modules/operations.service.ts';
import { PackageOrdersService } from './modules/package-orders.service.ts';
import { QuotesService } from './modules/quotes.service.ts';
import { TeamTalkService } from './modules/teamtalk.service.ts';
import { WebhooksService } from './modules/webhooks.service.ts';

export interface AgencyApp {
  db: DatabaseSync;
  dbPath: string;
  auth: AuthService;
  crm: CrmService;
  catalog: CatalogService;
  quotes: QuotesService;
  bookings: BookingsService;
  finance: FinanceService;
  banking: BankingService;
  operations: OperationsService;
  packageOrders: PackageOrdersService;
  teamtalk: TeamTalkService;
  webhooks: WebhooksService;
  close: () => void;
}

export function createApp(
  dbPath = ':memory:',
  { backupDirectory }: { backupDirectory?: string } = {},
): AgencyApp {
  const db = createDatabase(dbPath);
  const webhooks = new WebhooksService(db);
  const finance = new FinanceService(db, webhooks);
  const crm = new CrmService(db);
  const catalog = new CatalogService(db);
  const bookings = new BookingsService(db, webhooks);
  const teamtalk = new TeamTalkService(db);

  return {
    db,
    dbPath,
    auth: new AuthService(db, backupDirectory),
    crm,
    catalog,
    quotes: new QuotesService(db, webhooks),
    bookings,
    packageOrders: new PackageOrdersService(db, catalog, crm, bookings, finance, webhooks),
    finance,
    banking: new BankingService(db, finance),
    operations: new OperationsService(db),
    teamtalk,
    webhooks,
    close: () => {
      teamtalk.closeAllStreams();
      db.close();
    },
  };
}
