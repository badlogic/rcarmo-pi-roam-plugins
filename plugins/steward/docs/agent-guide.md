# Steward

A Steward makes selected chat models from an existing provider available in one place. Auto can choose among those models when enabled.

Select a Steward model the same way you select any other model. Steward supplies no agent tools. Non-whitelisted models have no definition through Steward and direct requests for them are refused. The `rcarmo.steward.masking` contract is for other plugins’ server facets; agents cannot use it to inspect what a Steward masks.

A person chooses an upstream in Steward Settings. They need Configure on the Steward, Manage on the provider, and Share in the provider’s home. The person also uses **Disable here** on the upstream provider in each folder where direct access is unwanted. Agents cannot perform either step through Steward. An empty whitelist exposes no models; tell the person if configuration is missing or approval needs to be renewed.

Auto shows the model name in parentheses below the reply and in that conversation’s composer. The label identifies the answering model, not the classifier. It adds no text to the next model request. You can mention any model in a reply or tool argument without selecting it.

When the classifier fails, Auto uses the least powerful whitelisted model unless a person chooses another fallback. If Steward reports that it cannot safely resume a tool round, tell the person to start a new turn. Do not retry the same tool result through a different model.

Steward filters the configured authorization for each upstream dispatch before a caller sees a reply. Adapters are trusted code: credentials they obtain or generate internally, including Amazon Bedrock's ambient AWS credentials, are not observable to Steward. Tell the person to use an adapter they trust not to emit those credentials. The temporary broker uses the selected prompt-cache retention but does not warm caches in the background.
