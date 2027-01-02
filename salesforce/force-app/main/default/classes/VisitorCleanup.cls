/**
 * Deletes portfolio visitors after 90 days. The privacy note on the portfolio
 * promises this, so change both together. It also keeps the org's storage free.
 * Scheduled daily by VisitorSetup.
 */
public without sharing class VisitorCleanup implements Schedulable {
    public static final Integer KEEP_DAYS = 90;

    public void execute(SchedulableContext context) {
        deleteExpired();
    }

    public static void deleteExpired() {
        Datetime cutoff = Datetime.now().addDays(-KEEP_DAYS);
        // Deleting and emptying the recycle bin both count towards the limit of
        // 10,000 rows. Anything left over goes the next day.
        List<Portfolio_Visitor__c> expired = [
            SELECT Id
            FROM Portfolio_Visitor__c
            WHERE CreatedDate < :cutoff
            LIMIT 5000
        ];
        if (expired.isEmpty()) {
            return;
        }

        delete expired;
        // Otherwise they could still be restored for another 15 days.
        Database.emptyRecycleBin(expired);
    }
}
