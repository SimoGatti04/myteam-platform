# Backend Core — prossimi passaggi tecnici

**Aggiornato il 2 dicembre 2026.** Le funzioni elencate qui sono già definite nei contratti correnti; nessuna riga implica deploy o accesso a servizi reali.

| Area | Passo necessario | Ambiente ammesso |
|---|---|---|
| Migrazioni `0052–0056` | Applicare da zero e aggiornare uno schema popolato, verificando vincoli, dati residui e readback. | PostgreSQL locale dedicato `_test` |
| Provider CSI | Verificare slot configurati, deduplica per slot, history e riavvio multi-processo con transport stub. | Test d'integrazione `_test`, senza rete CSI |
| Statistiche e standings | Verificare DTO senza metadata di incompletezza e nessuna fuga di valori `hidden`. | Test d'integrazione `_test` e fixture pubbliche |
| LIVE | Verificare clock, pausa/ripresa, periodi manuali, eventi, presenze e correzioni cross-client. | Test d'integrazione `_test`; poi prova locale autorizzata dei client |
| Policy di campagna CSI | Verificare il primo run programmato dopo il rilascio. Policy senza scadenza e programmazione disabilitata verificate su PostgreSQL 16 isolato. | Conferma operativa dalla cronologia sync del rilascio |

Per il risultato eseguito più recente, usare [STATUS.md](STATUS.md). Non mantenere qui checkpoint o liste di tranche già concluse.
