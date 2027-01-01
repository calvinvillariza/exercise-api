/** Tests see none of the org's real leads, and everything they insert is rolled
 * back afterwards. */
@IsTest
private class LeadRatingServiceTest {
    private static Lead demoRequest(String company) {
        return new Lead(
            LastName = 'Visitor',
            Company = company,
            External_Id__c = UUID.randomUUID().toString()
        );
    }

    /** Duplicate rules would refuse our look-alike leads; exercise-api sends the
     * same option. */
    private static void save(List<Lead> leads) {
        Database.DMLOptions options = new Database.DMLOptions();
        options.DuplicateRuleHeader.allowSave = true;
        for (Database.SaveResult result : Database.insert(leads, options)) {
            Assert.isTrue(result.isSuccess(), String.valueOf(result.getErrors()));
        }
    }

    private static String ratingOf(Lead lead) {
        return [SELECT Rating FROM Lead WHERE Id = :lead.Id].Rating;
    }

    @IsTest
    static void firstLeadFromACompanyIsWarm() {
        Lead lead = demoRequest('Example Ltd');
        save(new List<Lead>{ lead });

        Assert.areEqual('Warm', ratingOf(lead));
    }

    @IsTest
    static void anotherLeadFromAKnownCompanyIsHotWhateverTheCase() {
        save(new List<Lead>{ new Lead(LastName = 'Existing', Company = 'Example Ltd') });

        Lead lead = demoRequest('EXAMPLE ltd');
        save(new List<Lead>{ lead });

        Assert.areEqual('Hot', ratingOf(lead));
    }

    @IsTest
    static void leavesHandAddedAndAlreadyRatedLeadsAlone() {
        Lead byHand = new Lead(LastName = 'Manual', Company = 'Example Ltd');
        Lead rated = demoRequest('Other Ltd');
        rated.Rating = 'Cold';
        save(new List<Lead>{ byHand, rated });

        Assert.isNull(ratingOf(byHand));
        Assert.areEqual('Cold', ratingOf(rated));
    }

    @IsTest
    static void retryKeepsTheFirstRating() {
        Lead lead = demoRequest('Example Ltd');
        save(new List<Lead>{ lead });

        // What exercise-api does when a visitor sends the same request again.
        upsert new Lead(
            LastName = 'Visitor',
            Company = 'Example Ltd',
            External_Id__c = lead.External_Id__c
        ) External_Id__c;

        Assert.areEqual('Warm', ratingOf(lead));
    }

    @IsTest
    static void handles200LeadsWithOneQuery() {
        List<Lead> leads = new List<Lead>();
        for (Integer i = 0; i < 200; i++) {
            leads.add(demoRequest('Company ' + Math.mod(i, 100)));
        }

        Test.startTest();
        LeadRatingService.rateDemoRequests(leads);
        Integer queries = Limits.getQueries();
        Test.stopTest();

        Assert.areEqual(1, queries, 'must not query once per lead');
        Assert.areEqual('Warm', leads[0].Rating);
        Assert.areEqual('Hot', leads[100].Rating, 'second lead from Company 0');
    }
}
