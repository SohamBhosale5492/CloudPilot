import { PrismaClient, Project, Prisma } from "@prisma/client";

export class InvalidCursorError extends Error {
  readonly statusCode = 400;
  constructor(message = "Invalid pagination cursor.") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

export interface CreateProjectInput {
  name: string;
  organizationId?: string;
  repositoryUrl?: string;
  expectedModel?: unknown;
  targetConfig?: unknown;
}

export interface UpdateProjectInput {
  name?: string;
  repositoryUrl?: string;
  expectedModel?: unknown;
  targetConfig?: unknown;
}

export interface ListProjectsOptions {
  limit?: number;
  cursor?: string;
  includeArchived?: boolean;
  organizationIds?: readonly string[];
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor?: string;
  hasMore: boolean;
}

export class ProjectRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(tenantId: string, input: CreateProjectInput): Promise<Project> {
    return this.prisma.project.create({
      data: {
        tenantId,
        ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
        name: input.name,
        repositoryUrl: input.repositoryUrl ?? null,
        expectedModel: input.expectedModel as Prisma.InputJsonValue ?? Prisma.JsonNull,
        targetConfig: input.targetConfig as Prisma.InputJsonValue ?? Prisma.JsonNull
      } as Prisma.ProjectUncheckedCreateInput
    });
  }

  async findById(tenantId: string, projectId: string): Promise<Project | null> {
    return this.prisma.project.findFirst({
      where: {
        id: projectId,
        tenantId
      }
    });
  }

  async findByName(tenantId: string, name: string): Promise<Project | null> {
    const supportsOrganizationId = Boolean(
      Prisma.ProjectScalarFieldEnum && "organizationId" in Prisma.ProjectScalarFieldEnum
    );
    if (supportsOrganizationId) {
      return this.prisma.project.findFirst({
        where: {
          tenantId,
          organizationId: null,
          name
        } as Prisma.ProjectWhereInput
      });
    }
    return this.prisma.project.findFirst({
      where: {
        tenantId,
        name
      }
    });
  }

  async findByNameInOrganization(organizationId: string, name: string): Promise<Project | null> {
    return this.prisma.project.findFirst({
      where: {
        organizationId,
        name
      } as Prisma.ProjectWhereInput
    });
  }

  async list(tenantId: string, options: ListProjectsOptions = {}): Promise<PaginatedResult<Project>> {
    const rawLimit = options.limit !== undefined && Number.isFinite(options.limit) ? options.limit : 20;
    const limit = Math.min(Math.max(rawLimit, 1), 100);

    if (options.organizationIds && options.organizationIds.length === 0) {
      return { items: [], hasMore: false };
    }

    const supportsArchivedAt = Boolean(
      Prisma.ProjectScalarFieldEnum && "archivedAt" in Prisma.ProjectScalarFieldEnum
    );
    const where = {
      tenantId,
      ...(options.organizationIds ? { organizationId: { in: [...options.organizationIds] } } : {}),
      ...(!options.includeArchived && supportsArchivedAt ? { archivedAt: null } : {})
    } as Prisma.ProjectWhereInput;

    // If a cursor is supplied, verify it exists within this tenant
    // to prevent cross-tenant cursor traversal or invalid cursor crashes.
    if (options.cursor) {
      const cursorRecord = await this.prisma.project.findFirst({
        where: { id: options.cursor, ...where }
      });
      if (!cursorRecord) {
        throw new InvalidCursorError(`Invalid cursor: project '${options.cursor}' not found in tenant.`);
      }
    }

    // Deterministic ordering: primary sort by createdAt desc, tie-breaker by id desc.
    // skip: 1 skips the cursor item itself so next page begins with the next record.
    const items = await this.prisma.project.findMany({
      where,
      take: limit + 1,
      skip: options.cursor ? 1 : 0,
      cursor: options.cursor ? { id: options.cursor } : undefined,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }]
    });

    const hasMore = items.length > limit;
    const resultItems = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore ? resultItems[resultItems.length - 1].id : undefined;

    return {
      items: resultItems,
      nextCursor,
      hasMore
    };
  }

  async update(tenantId: string, projectId: string, input: UpdateProjectInput): Promise<Project | null> {
    const existing = await this.findById(tenantId, projectId);
    if (!existing) {
      return null;
    }

    return this.prisma.project.update({
      where: { id: projectId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.repositoryUrl !== undefined ? { repositoryUrl: input.repositoryUrl } : {}),
        ...(input.expectedModel !== undefined
          ? { expectedModel: input.expectedModel as Prisma.InputJsonValue ?? Prisma.JsonNull }
          : {}),
        ...(input.targetConfig !== undefined
          ? { targetConfig: input.targetConfig as Prisma.InputJsonValue ?? Prisma.JsonNull }
          : {})
      }
    });
  }

  async delete(tenantId: string, projectId: string): Promise<boolean> {
    const existing = await this.findById(tenantId, projectId);
    if (!existing) {
      return false;
    }

    await this.prisma.project.delete({
      where: { id: projectId }
    });
    return true;
  }
}
