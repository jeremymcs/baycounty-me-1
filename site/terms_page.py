"""Terms of Use (/terms), served in the site layout and linked from the footer, sign-in forms, and apps."""


def terms_page():
    return '''<div class="page prose">
  <span class="eyebrow">Legal</span>
  <h1>Terms of use</h1>
  <p class="lede">These terms govern your use of BayCounty.me, the BayCounty.me public API and MCP connector, the Civic Ledger and BayCounty.me Staff mobile apps, and optional user, realtor, or government workspaces operated by Flux Labs.</p>
  <p class="muted small">Effective and last updated: December 16, 2026</p>

  <h2>1. Operator and acceptance</h2>
  <p>BayCounty.me is an independent public-records project built and run by <a href="https://fluxlabs.net/" target="_blank" rel="noopener">Flux Labs</a> in Panama City, Florida. By opening the website, calling the API, using the mobile apps, or signing in to an account or workspace, you agree to these Terms of use and our <a href="/privacy">Privacy Policy</a>.</p>

  <h2>2. Independent public records, not official advice</h2>
  <ul>
    <li><b>Independent service.</b> BayCounty.me is not affiliated with, endorsed by, or speaking for Bay County, Bay District Schools, any municipality, or any state or federal agency.</li>
    <li><b>Check the original record.</b> Budgets, tax rates, votes, contracts, campaign filings, inspections, and map layers come from government records and public feeds linked on each page and on <a href="/data-sources">Data sources</a>. Agencies may revise records, and lags or transcription errors can happen.</li>
    <li><b>No professional or official determination.</b> Nothing on BayCounty.me—including tax estimates, Amendment 3 projections, flood or evacuation zone lookups, school zone checks, or address reports and PDFs—is a land survey, title search, appraisal, legal or financial advice, flood determination, or official tax bill. Confirm any consequential decision directly with the Tax Collector, Property Appraiser, Supervisor of Elections, or responsible agency.</li>
    <li><b>Emergencies.</b> Always follow instructions from Bay County Emergency Services, law enforcement, FEMA, and the National Weather Service. Do not rely solely on website feeds, emails, or phone notifications for life-safety decisions.</li>
  </ul>

  <h2>3. Ask BayCounty.me (AI answers)</h2>
  <p>The <a href="/ask">Ask BayCounty.me</a> assistant uses Anthropic AI models to answer questions from the datasets published on this site. AI answers can summarize inaccurately or miss nuance, so always inspect the linked source records before citing or acting on an answer. Do not enter personal, confidential, or sensitive information into Ask prompts.</p>

  <h2>4. Open data, API, and acceptable use</h2>
  <ul>
    <li><b>Open data reuse.</b> Compiled datasets on <a href="/open-data">Open data</a> and <a href="/developers">the public API</a> are free to reuse for reporting, research, and civic tools with credit to BayCounty.me.</li>
    <li><b>Limits and API keys.</b> API and MCP callers must respect published rate limits and daily quotas. API keys issued by Flux Labs are for the named holder and may not be shared, sold, or used to evade limits.</li>
    <li><b>Prohibited conduct.</b> You may not overload or disrupt the site or API, bypass access controls or rate limits, probe private workspaces (<code>/admin</code>, <code>/staff</code>, <code>/finance</code>), upload malware or deceptive assets, scrape personal contact details, or use the site or apps for unlawful harassment, fraud, or impersonation. We may throttle, suspend, or revoke access at any time.</li>
  </ul>

  <h2>5. Resident accounts (My home)</h2>
  <p>Signing in at <a href="/account">My home</a> or in the app uses a one-time 6-digit code sent to your email. You are responsible for keeping access to that email inbox secure and for accurate saved-home and notification settings. You may update your preferences or permanently delete your account at any time in <a href="/account">My home</a> or app Settings.</p>

  <h2>6. Realtor console and outbound report emails</h2>
  <ul>
    <li><b>Agent compliance.</b> Real estate professionals using the <a href="/realtor">Realtor console</a> are solely responsible for the accuracy of their branding, license number, brokerage disclosures, custom disclaimers, and cover photos, and for complying with Florida real estate law, FREC rules, brokerage policies, and fair-housing laws.</li>
    <li><b>Sending reports by email.</b> Emails sent from the console are delivered from <code>hello@baycounty.me</code> under your name with replies directed to your address, subject to recipient caps and daily limits. You represent that every recipient consented or has an existing business relationship permitting the email, and you will not send unsolicited bulk mail or misleading content.</li>
    <li><b>No transaction role.</b> BayCounty.me compiles public records only and is not a party, broker, or adviser in any real estate transaction.</li>
  </ul>

  <h2>7. Government staff and finance workspaces</h2>
  <p>Authorized staff and elected officials using the government workspace (<code>/staff</code>), finance workspace (<code>/finance</code>), or the BayCounty.me Staff apps may access only the workspaces assigned to them. When posting notices, events, jobs, or emergency alerts or submitting financial or contract files, you represent that your agency authorizes the submission and that submitted files omit private individual names on check registers and rank-and-file employee names where restricted. Workspace activity is logged for auditability.</p>

  <h2>8. Intellectual property</h2>
  <p>Underlying government records remain public records of their issuing agencies. BayCounty.me software, design, editorial summaries, and compiled datasets belong to Flux Labs or their open-source and map licensors (including OpenStreetMap contributors). Agents retain ownership of branding images they upload and grant Flux Labs a limited license to store and render them in reports and emails until deleted.</p>

  <h2>9. Disclaimer of warranties and limitation of liability</h2>
  <p>BayCounty.me, its API, and the mobile apps are provided <b>"as is"</b> and <b>"as available"</b> without warranties of any kind, express or implied, including warranties of accuracy, completeness, merchantability, fitness for a particular purpose, or uninterrupted availability. To the fullest extent permitted by law, Flux Labs and its operators and contributors are not liable for any indirect, incidental, special, consequential, or punitive damages, or any loss of data, revenue, or property arising from your use of the service. Where liability cannot be excluded, total aggregate liability is limited to $100.</p>

  <h2>10. Changes, governing law, and contact</h2>
  <p>We may update these terms as features change; continued use after updates means you accept the revised terms. These terms are governed by the laws of the State of Florida, without regard to conflict-of-law rules, with exclusive venue in the state or federal courts serving Bay County, Florida.</p>
  <p>Questions about these terms? Email <a href="mailto:hello@fluxlabs.net">hello@fluxlabs.net</a> or use the <a href="/about#contact">contact form</a>.</p>
</div>'''
