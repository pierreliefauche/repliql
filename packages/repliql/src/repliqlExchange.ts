import {
  queryToChangeSubscription,
  type ChangeSubscription,
  type RowUpdate,
  changeSubscriptionTables,
  MATCH_ALL,
  compileChangeSubscription,
  type CompiledChangeSubscription,
  isChangeSubscriptionUpdate,
  ReactiveKysely,
} from '@repliql/reactive-kysely'
import {
  randomId,
  getFullFieldName,
  type Entity,
  isEntityHandle,
  getEntityRef,
  EntityPointer,
  EntityRef,
  execute,
  FieldResolver,
  compile,
  CompiledOperation,
  mapTypeNames,
  makeOperationsRegistry,
  ensureOperationId,
  setCacheOutcome,
} from '@repliql/utils'
import {
  type Operation,
  type Exchange,
  makeOperation,
  ExchangeIO,
  OperationResult,
  makeResult,
  makeErrorResult,
} from '@urql/core'
import DataLoader from 'dataloader'
import type { SelectQueryBuilder } from 'kysely'
import {
  filter,
  make,
  map,
  merge,
  mergeMap,
  pipe,
  share,
  subscribe,
  Subscription,
  takeUntil,
  tap,
} from 'wonka'

import type { Database } from './database'
import type { DatabaseSchema } from './database/schema'
import { MutationsProcessor } from './MutationsProcessor'
import { persistOperationResult } from './persistOperationResult'

type BaseResolverContext<SchemaExtension extends object> = {
  operation: Operation
  queryById: DataLoader<string, { id: string; data: unknown } | undefined>
  entityByRef: DataLoader<string, Entity | undefined>
  filterEntityPointers: (
    args: Parameters<Database['selectEntityPointersQuery']>[0],
  ) => Promise<EntityPointer[]>
  executeSelect: <O>(
    build: (
      db: ReactiveKysely<DatabaseSchema & SchemaExtension>,
    ) => SelectQueryBuilder<any, any, O>,
  ) => Promise<O[]>
}

type FieldResolverContext<SchemaExtension extends object> = BaseResolverContext<SchemaExtension> & {
  markAsStale: () => void
}

type MutationResolverContext<SchemaExtension extends object> =
  BaseResolverContext<SchemaExtension> & {
    patchEntity: (entity: Entity) => Promise<Entity>
  }

export type Resolvers<SchemaExtension extends object = {}> = {
  [K in 'Query' | 'Mutation' | (string & {})]: K extends 'Mutation'
    ? Record<string, FieldResolver<MutationResolverContext<SchemaExtension>>>
    : Record<string, FieldResolver<FieldResolverContext<SchemaExtension>>>
}

type RepliqlExchangeConfig<SchemaExtension extends object> = {
  db: Database<SchemaExtension>
  resolvers: Resolvers<SchemaExtension>
}

// Change subscriptions can target repliql's tables or the app's tables,
// and are only ever handled by table name
type AnyChangeSubscription = ChangeSubscription<any>

export function repliqlExchange<SchemaExtension extends object = {}>({
  db,
  resolvers,
}: RepliqlExchangeConfig<SchemaExtension>): Exchange {
  return ({ forward, ...input }) => {
    return _operations$ => {
      const mutationsProcessor = new MutationsProcessor<SchemaExtension>({
        db,
        client: input.client,
      })

      void db.migrate().then(() => mutationsProcessor.start())

      const liveQueryOperations = makeOperationsRegistry<{
        operation: Operation
        changeSubs: CompiledChangeSubscription[]
      }>({
        kinds: ['query'],
        eviction: {
          strategy: 'immediate',
        },
        onAdd: operation => ({ operation, changeSubs: [] }),
      })

      // Watched tables come from change subscriptions, so they can be any table name
      const reactiveDb: ReactiveKysely = db.repliqlClient
      const rowUpdateSubscriptionByTable = new Map<string, Subscription>()

      function watchTableRowUpdates(table: string) {
        if (rowUpdateSubscriptionByTable.has(table)) {
          return
        }

        const sub = pipe(reactiveDb.getTableRowUpdateSource(table), subscribe(onTableRowUpdate))
        rowUpdateSubscriptionByTable.set(table, sub)
      }

      function onTableRowUpdate(rowUpdate: RowUpdate) {
        lockAndFlushStaleOperations(() => {
          // Match any operation that depends on that row update
          for (const [opKey, { changeSubs }] of liveQueryOperations.entries()) {
            if (staleOpKeys.has(opKey)) {
              // Already stale, no need to double check
              continue
            }

            // Skip rows this operation wrote itself.
            const isOwnWrite = rowUpdate.newRow?.updatedByOperationKey === opKey

            const isStale =
              !isOwnWrite &&
              changeSubs.some(changeSub => isChangeSubscriptionUpdate(changeSub, rowUpdate))

            if (isStale) {
              staleOpKeys.add(opKey)
            }
          }
        })
      }

      const staleOpKeys = new Set<number>()
      const locks = new Set<string>()

      async function lockAndFlushStaleOperations<R>(
        callback: () => R | Promise<R>,
      ): Promise<void | R> {
        const lock = randomId()
        locks.add(lock)

        return Promise.resolve()
          .then(() => callback())
          .catch(error => console.error('Error in lock and flush callback', error))
          .finally(() => {
            locks.delete(lock)
            reexecuteStaleOperations()
          })
      }

      function reexecuteStaleOperations() {
        if (locks.size !== 0) {
          return
        }

        const opKeys = [...staleOpKeys]
        staleOpKeys.clear()

        for (const opKey of opKeys) {
          const operation = liveQueryOperations.get(opKey)?.operation
          if (operation) {
            input.client.reexecuteOperation(
              makeOperation(operation.kind, operation, {
                ...operation.context,
                requestPolicy: 'cache-only',
              }),
            )
          }
        }
      }

      const operations$ = pipe(
        ensureOperationId(_operations$),
        // Keep track of live query operations
        tap(liveQueryOperations.spy),
        share,
      )

      function watchOperation(
        operation: Operation,
        visits: {
          changeSubscriptions: AnyChangeSubscription[]
          entities: { [key: string]: Set<string> }
          queries: string[]
        },
      ) {
        const liveOp = liveQueryOperations.get(operation.key)
        if (!liveOp) {
          return
        }

        // Watch changes
        const changeSubscriptions: AnyChangeSubscription[] = [...visits.changeSubscriptions]

        const watchedQueryIds = visits.queries as string[]
        if (watchedQueryIds.length) {
          changeSubscriptions.push({
            filter: {
              queries: [
                {
                  id: { $in: watchedQueryIds },
                },
              ],
            },
            selection: {
              queries: {
                data: true,
              },
            },
          } satisfies ChangeSubscription<DatabaseSchema>)
        }

        const watchedEntities = visits.entities as {
          [key: string]: Set<string>
        }
        const refsByWatchedFields: Record<string, { refs: EntityRef[]; fields: string[] }> = {}

        for (const [ref, fieldsSet] of Object.entries(watchedEntities)) {
          const fields = [...fieldsSet].sort()
          const key = JSON.stringify(fields)

          refsByWatchedFields[key] ||= { refs: [], fields }
          refsByWatchedFields[key].refs.push(ref as EntityRef)
        }

        for (const { refs, fields } of Object.values(refsByWatchedFields)) {
          const data: Record<string, true> = {}

          for (const field of fields) {
            data[field] = true
          }

          changeSubscriptions.push({
            filter: {
              entities: [
                {
                  __ref: { $in: refs },
                },
              ],
            },
            selection: {
              entities: {
                data,
              },
            },
          } satisfies ChangeSubscription<DatabaseSchema>)
        }

        const compiledChangeSubs: CompiledChangeSubscription[] = []

        for (const changeSub of changeSubscriptions) {
          // Compile sub and record for later match
          compiledChangeSubs.push(compileChangeSubscription(changeSub))
          // Ensure we watch each table from sub
          const tables = changeSubscriptionTables(changeSub)
          if (tables === MATCH_ALL) {
            reactiveDb
              .getAllTables()
              .then(tables => tables.map(table => watchTableRowUpdates(table)))
          } else {
            for (const table of tables) {
              watchTableRowUpdates(table)
            }
          }
        }

        // Set compiled subs on liveOp
        liveOp.changeSubs = compiledChangeSubs
      }

      const compiledByOperationKey = new Map<number, CompiledOperation>()

      async function executeOperation(operation: Operation) {
        const mutation = await mutationsProcessor.initMutation(operation)

        const queryById = new DataLoader<string, { id: string; data: unknown } | undefined>(
          async queryIds => {
            console.time('=== LOAD QUERY ' + queryIds.join(', '))
            const queries = await db.getQueriesById({ queryIds })
            console.timeEnd('=== LOAD QUERY ' + queryIds.join(', '))
            return queryIds.map(queryId => queries.find(q => q.id === queryId) || undefined)
          },
        )

        const entityByRef = new DataLoader<EntityRef, Entity | undefined>(async entityRefs => {
          console.time('=== LOAD ENTITY ' + entityRefs.join(', '))
          const entities = await db.getEntitiesByRef({ entityRefs })
          console.timeEnd('=== LOAD ENTITY ' + entityRefs.join(', '))
          return entityRefs.map(
            entityRef => entities.find(e => e.__ref === entityRef)?.data || undefined,
          )
        })

        const visits: {
          changeSubscriptions: AnyChangeSubscription[]
          entities: { [key: string]: Set<string> }
          queries: string[]
        } = { entities: {}, queries: [], changeSubscriptions: [] }

        const trackEntityVisit = (ref: string, fieldName: string) => {
          if (['__typename', 'id'].includes(fieldName)) {
            // Typename and ID do not change, we don't need to watch them
            return
          }

          visits.entities[ref] ||= new Set()
          visits.entities[ref].add(fieldName)
        }

        const filterEntityPointers: BaseResolverContext<SchemaExtension>['filterEntityPointers'] =
          async args => {
            const query = db.selectEntityPointersQuery(args)

            const changeSub = queryToChangeSubscription(query)
            if (changeSub) {
              visits.changeSubscriptions.push(changeSub)
            }

            return query.execute()
          }

        const executeSelect: BaseResolverContext<SchemaExtension>['executeSelect'] =
          async queryBuilder => {
            const query = queryBuilder(db.extendedClient)

            const changeSub = queryToChangeSubscription(query)
            if (changeSub) {
              visits.changeSubscriptions.push(changeSub)
            }

            return query.execute()
          }

        const patchEntity: MutationResolverContext<SchemaExtension>['patchEntity'] =
          async entity => {
            operation.context.optimistic = true

            const entities = await db.patchEntities({
              mutationId: mutation!.id,
              byOperationKey: operation.key,
              entities: [entity],
            })

            return entities?.[0] || entity
          }

        let isStale = false
        const markAsStale = () => {
          isStale = true
        }

        const fieldResolverContext: FieldResolverContext<SchemaExtension> = {
          markAsStale,
          operation,
          filterEntityPointers,
          entityByRef,
          queryById,
          executeSelect,
        }

        const mutationResolverContext: MutationResolverContext<SchemaExtension> = {
          operation,
          filterEntityPointers,
          entityByRef,
          queryById,
          patchEntity,
          executeSelect,
        }

        // Filter undefined values from variables before calling execute()
        // to support default values within directives.
        const variableValues = Object.create(null)
        if (operation.variables) {
          for (const key in operation.variables) {
            if (operation.variables[key] !== undefined) {
              variableValues[key] = operation.variables[key]
            }
          }
        }

        if (!compiledByOperationKey.has(operation.key)) {
          compiledByOperationKey.set(operation.key, compile(operation.query))
        }

        const { data, errors } = await execute<void>({
          compiled: compiledByOperationKey.get(operation.key)!,
          variableValues,
          context: undefined,
          fieldResolver: async (parent, args, _ctx, info) => {
            const fieldName = getFullFieldName({ name: info.fieldName, args })

            if (isEntityHandle(parent)) {
              const ref = getEntityRef(parent)
              trackEntityVisit(ref, fieldName)
              const parentEntity = await entityByRef.load(ref)
              if (parentEntity) {
                parent = parentEntity
              }
            }

            const parentType: keyof Resolvers<SchemaExtension> = parent
              ? parent.__typename
              : info.rootOperation === 'query'
                ? 'Query'
                : 'Mutation'

            if (parentType === 'Mutation') {
              const resolver = resolvers.Mutation?.[info.fieldName]
              if (resolver) {
                return resolver(parent, args, mutationResolverContext, info)
              }
            } else {
              const resolver = resolvers[parentType]?.[info.fieldName]
              if (resolver) {
                return resolver(parent, args, fieldResolverContext, info)
              }
            }

            if (!parent) {
              if (parentType === 'Query') {
                visits.queries.push(fieldName)
                const query = await queryById.load(fieldName)
                if (query) {
                  return query.data
                }
              }

              throw new Error('no resolver or parent ' + fieldName)
            }

            let value = parent[fieldName]
            if (typeof value === 'undefined') {
              console.error(`Incomplete data fieldName=${fieldName}`)
              throw new Error(`Incomplete data fieldName=${fieldName}`)
            }

            if (typeof value === 'function') {
              value = await value()
            }

            return value
          },
        })

        if (operation.kind === 'mutation') {
          mutationsProcessor.runCycle()
        } else {
          if (!errors?.length) {
            watchOperation(operation, visits)
          }
        }

        return { data, errors, isStale }
      }

      const executeExchange: ExchangeIO = mergeMap((operation: Operation) => {
        const { key } = operation
        const teardown$ = pipe(
          operations$,
          filter(op => op.kind === 'teardown' && op.key === key),
        )

        return pipe(
          make<OperationResult>(observer => {
            let ended = false

            Promise.resolve()
              .then(() => {
                if (ended) return
                return lockAndFlushStaleOperations(() => executeOperation(operation))
              })
              .then(result => {
                if (ended || !result) {
                  return
                }

                const opResult = makeResult(operation, result)
                setCacheOutcome(
                  opResult,
                  typeof result.data !== 'undefined' && !result.errors?.length ? 'hit' : 'miss',
                )

                if (result.isStale) {
                  opResult.stale = true
                }

                observer.next(opResult)
              })
              .catch(error => {
                observer.next(makeErrorResult(operation, error))
              })
              .finally(() => observer.complete())

            return () => {
              ended = true
            }
          }),
          takeUntil(teardown$),
        )
      })

      const localResults$ = pipe(
        operations$,
        filter(
          op =>
            (op.kind === 'query' || op.kind === 'mutation') &&
            op.context.requestPolicy !== 'network-only',
        ),
        // tap(op => console.time(`===== LOCAL RESOLUTION ${op.kind} ${op.key}`)),
        executeExchange,
        // tap(r => {
        //   console.timeEnd(`===== LOCAL RESOLUTION ${r.operation.kind} ${r.operation.key}`)
        //   console.log('===== LOCAL HIT VISITS', r.error, r.data)
        // }),
        tap(result => {
          if (result.operation.context.requestPolicy === 'cache-and-network') {
            result.stale = true
          }
        }),
        share,
      )

      const fetchResults$ = pipe(
        merge([
          // Forward failed local results, if not cache only or cache-and-network
          pipe(
            localResults$,
            filter(
              r =>
                Boolean(r.error || r.stale) &&
                r.operation.context.requestPolicy !== 'cache-only' &&
                r.operation.context.requestPolicy !== 'cache-and-network',
            ),
            map(result => {
              result.stale = true
              return result.operation
            }),
          ),
          // Forward operations that should be fetched whatever the cache result.
          // Mutations are processor-only; pass through any unknown kinds.
          pipe(
            operations$,
            filter(
              op =>
                (op.kind !== 'mutation' && op.kind !== 'query') ||
                (op.kind === 'query' &&
                  (op.context.requestPolicy === 'cache-and-network' ||
                    op.context.requestPolicy === 'network-only')) ||
                (op.kind === 'mutation' && op.context.requestPolicy === 'network-only'),
            ),
          ),
        ]),
        map(mapTypeNames),
        forward,
        tap(async result => {
          await lockAndFlushStaleOperations(async () => {
            if (!result.error) {
              persistOperationResult({ db })(result)

              if (
                result.operation.kind === 'query' &&
                !liveQueryOperations.get(result.operation.key)?.changeSubs.length
              ) {
                console.log('==== EXECUTE AFTER FETCH')
                // This operation has no live change listener,
                // so execute it against cache to trigger a DB watch.
                // This can happen if the cache missed (no cache = no resolution = we don't know what to watch)
                await executeOperation(result.operation).catch(error =>
                  console.error('Failed to re-execute operation after fetch', error),
                )
              }
            }

            mutationsProcessor.onMutationResult(result)
          })
        }),
        filter(r => !r.error),
      )

      return merge([
        fetchResults$,
        // From cache
        pipe(
          localResults$,
          filter(r => !r.error || r.operation.context.requestPolicy === 'cache-only'),
        ),
      ])
    }
  }
}
