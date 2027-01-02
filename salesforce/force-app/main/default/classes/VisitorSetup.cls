/**
 * The setup that a deploy can't do: gives the current user access to portfolio
 * visitors and schedules the daily cleanup. The Salesforce workflow runs it
 * after every deploy, so it must be safe to repeat.
 */
public with sharing class VisitorSetup {
    public static final String JOB_NAME = 'Portfolio visitor cleanup';
    private static final String DAILY_AT_3 = '0 0 3 * * ?';

    public static void run() {
        Id userId = UserInfo.getUserId();
        Id accessId = [SELECT Id FROM PermissionSet WHERE Name = 'Portfolio_Visitors'].Id;

        Integer assigned = [
            SELECT COUNT()
            FROM PermissionSetAssignment
            WHERE PermissionSetId = :accessId AND AssigneeId = :userId
        ];
        if (assigned == 0) {
            insert new PermissionSetAssignment(
                PermissionSetId = accessId,
                AssigneeId = userId
            );
        }

        Integer scheduled = [
            SELECT COUNT()
            FROM CronTrigger
            WHERE CronJobDetail.Name = :JOB_NAME
        ];
        if (scheduled == 0) {
            System.schedule(JOB_NAME, DAILY_AT_3, new VisitorCleanup());
        }
    }
}
