import { AuthRoles } from '@repo/db'
import { catchAsync, sendResponse } from '@repo/shared'
import httpStatus from 'http-status'
import { artistServicesServices } from './artist-services.services'
import { getUserFromRequest } from '@app/libs'

const createArtistServices = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.createArtistServices(user, req.body)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'Service created successfully!',
    data: result,
  })
})

const updateArtistServices = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.updateArtistServices(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Service updated successfully!',
    data: result,
  })
})

const toggleFeatured = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.toggleFeatured(user, req.params.id as string)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result?.message,
    data: null,
  })
})

const togglePopular = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.togglePopular(user, req.params.id as string)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result?.message,
    data: null,
  })
})

/** An artist's email and phone are for admins only. */
const isAdminRole = (role?: string) =>
  role === AuthRoles.ADMIN || role === AuthRoles.SUPER_ADMIN

const hideArtistContacts = (rows: any[], role?: string) =>
  isAdminRole(role)
    ? rows
    : rows.map(({ artistEmail: _email, artistPhone: _phone, ...row }) => row)

const getAllArtistServices = catchAsync(async (req, res) => {
  const result = await artistServicesServices.getAllArtistServices(
    req.query,
    isAdminRole((req as any).user?.role)
  )
  const data = hideArtistContacts(result.data, (req as any).user?.role)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Services retrieved successfully!',
    data,
    meta: result.meta,
  })
})
const getAllActiveArtistServices = catchAsync(async (req, res) => {
  const result = await artistServicesServices.getAllActiveArtistServices(
    req.query,
    isAdminRole((req as any).user?.role)
  )
  const data = hideArtistContacts(result.data, (req as any).user?.role)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Active services retrieved successfully!',
    data,
    meta: result.meta,
  })
})

const getMyArtistServices = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.getMyArtistServices(user, req.query)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Services retrieved successfully!',
    data: result.data,
    meta: result.meta,
  })
})

const getArtistServicesById = catchAsync(async (req, res) => {
  const result = await artistServicesServices.getArtistServicesById(req.params.id as string)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Service retrieved successfully!',
    data: result,
  })
})

const deleteArtistServicesById = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await artistServicesServices.deleteArtistServicesById(user, req.params.id as string)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Service deleted successfully!',
    data: result,
  })
})

export const artistServicesControllers = {
  createArtistServices,
  updateArtistServices,
  getAllArtistServices,
  getAllActiveArtistServices,
  getMyArtistServices,
  getArtistServicesById,
  deleteArtistServicesById,
  toggleFeatured,
  togglePopular,
}
