# VAW-39 replacement scope for independent acceptance

[Owner scope amendment](https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a)

The existing staging observer passed before provisioning. Node 24.14.1 ran a scoped copy of the existing provisioner for only `onderwys-test-1/vaw-39-onderwys-test-003`. It verified the two approved payload hashes before upload, then checked folder parents, file IDs, sizes, ETags and item-ID downloads after create-only upload. It found two RAW files, an empty READY inventory and no matching archive job. The sanitized manifest records only the four new identities. Vakansie provisioning did not run.

The resolver pins the replacement manifest digest and checks its drive and root against the existing evidence. Its selected jobs are Onderwys `003` and Vakansie `002`. The private binding pins the amended resolver. The provider and observer retain the accepted hashes.

## Source digests

- Provider `1a5e9d132f16640f43f89a5f2234be7099308e8858c19dd516077c4e3f059333`
- Binding `0e2207f283c272890bbfb75bed2d66ab59789e262abaa63ba96a5bb80b262aaa`
- Observer `f19dda475b0f9f6208455f5b82f0fc3d964473bd81c94d2ba7ae0835c0a1ff9a`
- Targets `712c8775d41644334b1629ba720923cd789d3a101eb431683661d8f0c1bb5cfd`
- Provisioning evidence `727aed0e783581e35de71c05df1f3418244f3aa31148adf0c54e072bec813a48`

## Offline evidence

Run without staging credentials using Node 24. The candidate directory contains exact review files and a private allocation record pointing to a new empty D1 directory.

```sh
node verify-replacement.mjs /absolute/path/to/certified/article-watcher /absolute/path/to/private/candidate /absolute/path/to/prior/approval.json 2026-11-27T14:24:45.960299Z
```

Observed exit 0. The old job failed at `VAW39_SUPERVISED_JOB_DRIFT`. The replacement pair passed the binding scope checks and reached the credential gate. The fixture checked the certified policy blob and parsed policy digests, both category hierarchies, retained Vakansie identities, absent old IDs from the new approval, fresh D1 tables and STOP denial. The test forbade network requests.

- Fresh allocation `vaw-39-replacement.fCsSQr`
- Ordinary approval digest `0eec8e711624975f24326332538e07f298e6c31e5858a755175ebf3a3209d757`
- Recomputed Onderwys source revision `1aa7226ff7aa5e0f1e022749be84e045b6040d10ab1a1d0183dd5dd84f8e0c2e`

The candidate and approval remain local and held by STOP for independent acceptance. The installed runtime and failed attempt were preserved. Application main and policy YAML are unchanged.
