/** Made-up people only: the workflow's logs are public. */
@IsTest
private class VisitorTest {
    private static Portfolio_Visitor__c visitorFrom(Integer daysAgo) {
        Portfolio_Visitor__c visitor = new Portfolio_Visitor__c(
            Name = 'Test Visitor',
            Company__c = 'Example Ltd',
            External_Id__c = UUID.randomUUID().toString()
        );
        insert visitor;
        Test.setCreatedDate(visitor.Id, Datetime.now().addDays(-daysAgo));
        return visitor;
    }

    @IsTest
    static void cleanupDeletesOnlyVisitorsOlderThan90Days() {
        Portfolio_Visitor__c expired = visitorFrom(91);
        Portfolio_Visitor__c recent = visitorFrom(89);

        new VisitorCleanup().execute(null);

        List<Portfolio_Visitor__c> left = [SELECT Id FROM Portfolio_Visitor__c];
        Assert.areEqual(1, left.size());
        Assert.areEqual(recent.Id, left[0].Id);
        // Emptied records stay queryable for a while, but can't be restored.
        Assert.isFalse(
            Database.undelete(expired.Id, false).isSuccess(),
            'must not stay in the recycle bin'
        );
    }

    @IsTest
    static void setupCanRunAfterEveryDeploy() {
        Test.startTest();
        VisitorSetup.run();
        VisitorSetup.run();
        Test.stopTest();

        Assert.areEqual(
            1,
            [
                SELECT COUNT()
                FROM PermissionSetAssignment
                WHERE
                    PermissionSet.Name = 'Portfolio_Visitors'
                    AND AssigneeId = :UserInfo.getUserId()
            ]
        );
        Assert.areEqual(
            1,
            [SELECT COUNT() FROM CronTrigger WHERE CronJobDetail.Name = :VisitorSetup.JOB_NAME]
        );
    }
}
